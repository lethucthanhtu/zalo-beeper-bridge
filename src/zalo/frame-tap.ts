// Websocket frame tap in front of the zca-js listener.
//
// Zalo delivers 1-1 messages of accounts in its E2EE rollout as cmd 551 instead of
// 501 (Zalo Web: SignalCommands.MSG.RECEIVE_ONEONE). zca-js only handles 501, so
// those DMs were dropped silently — the listener looked "connected" but no DM ever
// arrived. The payload envelope is identical, so rewriting the header cmd to 501
// routes them through the normal DM handler (zca-js PR #384, closed unmerged).
// zca-js 2.3.0 handles cmd 551 itself ([501, 551].includes(cmd)), so the rewrite is
// now redundant but harmless; it stays until 2.3.0 is proven on a live account.
// Unknown cmds are logged once each so future protocol drift is visible.
import { unzipSync } from 'node:zlib';
import { errorMessage } from '../error-message.ts';
import { parseParams } from '../util.ts';
import type { ZaloCallSignal } from './types.ts';

// version(u8) | cmd(u16 LE) | subCmd(i8) — mirrors zca-js listen.js getHeader
const HEADER_BYTES = 4;
const E2EE_DM_CMD = 551;
const DM_CMD = 501;
// Control pushes (upload file_done, group events …)
const CONTROL_CMD = 601;
// Every cmd zca-js 2.3.0 listen.js handles (551 included)
const KNOWN_CMDS = new Set([1, 2, 501, 502, 510, 511, 521, 522, 551, 601, 602, 610, 611, 612, 3000]);

/**
 * Decodes the 4-byte binary header of a Zalo websocket frame.
 *
 * @returns version / cmd / subCmd, or null when the frame is shorter than a header
 */
export function readHeader(frame: Buffer): { version: number; cmd: number; subCmd: number } | null {
  if (frame.byteLength < HEADER_BYTES) return null;
  return { version: frame[0]!, cmd: frame.readUInt16LE(1), subCmd: frame[3]! };
}

/**
 * Returns the frame to hand to zca-js (a rewritten copy for E2EE DM pushes).
 * Only version-1 / cmd-551 / subCmd-0 frames are rewritten (cmd → 501); the input
 * buffer is never mutated and every other frame is returned as-is.
 */
export function rerouteFrame(frame: Buffer): Buffer {
  const header = readHeader(frame);
  if (!header || header.version !== 1 || header.cmd !== E2EE_DM_CMD || header.subCmd !== 0) return frame;
  const copy = Buffer.from(frame);
  copy.writeUInt16LE(DM_CMD, 1);
  return copy;
}

// ZALO_WS_TRACE=1 logs every frame header (cmd/subCmd/size only, never content)
const TRACE = process.env.ZALO_WS_TRACE === '1';

/**
 * Structure of a decoded payload — key names, types and array sizes, never values.
 * Used to diagnose unknown cmds in logs without leaking message content. A key
 * that is not a plain field name can be an id or text, so it prints as `?`.
 *
 * @param depth how many object/array levels to expand before printing `{…}`
 */
export function describeShape(
  value: unknown,
  depth = 3,
  opts: { expandJson?: boolean; smallInts?: boolean } = {},
): string {
  if (Array.isArray(value))
    return `[${value.length}]${value.length && depth > 0 ? describeShape(value[0], depth - 1, opts) : ''}`;
  if (value && typeof value === 'object') {
    if (depth <= 0) return '{…}';
    return `{${Object.entries(value)
      .map(
        ([key, nestedValue]) =>
          `${/^[A-Za-z_]\w{0,39}$/.test(key) ? key : '?'}:${describeShape(nestedValue, depth - 1, opts)}`,
      )
      .join(',')}}`;
  }
  // JSON packed in a string (voip control `data`) — describe what it holds
  if (opts.expandJson && typeof value === 'string' && /^\s*[[{]/.test(value)) {
    try {
      return `json${describeShape(JSON.parse(value), depth, opts)}`;
    } catch {
      // not JSON
    }
  }
  // small integers are protocol enums (call type, state), never ids or content
  if (opts.smallInts && typeof value === 'number' && Number.isInteger(value) && Math.abs(value) < 100)
    return `number=${value}`;
  return typeof value;
}

/**
 * Decodes a frame body's `data` field. Mirrors zca-js utils.decodeEventData (not
 * exported by the package): encrypt 0 = plain JSON, 1 = base64 JSON; any other value
 * = URI-encoded base64, AES-GCM decrypted (iv | aad | ciphertext) when the session
 * key is known, and for 2/3 gunzipped when compressed. Only used for trace diagnostics.
 *
 * @param body parsed frame body (returned unchanged when it has no string data / numeric encrypt)
 * @param cipherKey base64 session key from the listener (absent before `cipher_key`)
 * @throws on invalid JSON, base64 or AES-GCM authentication failure
 */
async function decodePayload(
  body: { data?: unknown; encrypt?: unknown },
  cipherKey: string | undefined,
): Promise<unknown> {
  if (typeof body.data !== 'string' || typeof body.encrypt !== 'number') return body;
  if (body.encrypt === 0) return JSON.parse(body.data);
  let payloadBytes: Buffer = Buffer.from(body.encrypt === 1 ? body.data : decodeURIComponent(body.data), 'base64');
  if (body.encrypt !== 1 && cipherKey && payloadBytes.length >= 48) {
    const bytes = new Uint8Array(payloadBytes);
    const algorithm = { name: 'AES-GCM', iv: bytes.slice(0, 16), tagLength: 128, additionalData: bytes.slice(16, 32) };
    const key = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(Buffer.from(cipherKey, 'base64')),
      algorithm,
      false,
      ['decrypt'],
    );
    payloadBytes = Buffer.from(await crypto.subtle.decrypt(algorithm, key, bytes.slice(32)));
  }
  // zca-js inflates encrypt-2 payloads (pako, zlib format); unzip also takes gzip
  if (body.encrypt === 2) {
    try {
      payloadBytes = unzipSync(payloadBytes);
    } catch {
      // not compressed
    }
  }
  return JSON.parse(payloadBytes.toString('utf8'));
}

type WsLike = { onmessage: ((event: { data: unknown }) => unknown) | null };
const tappedSockets = new WeakSet<object>();
const reportedCmds = new Set<number>();

/**
 * Wraps the listener's current websocket (call on every "connected" — zca-js opens a new ws per (re)connect).
 * Replaces `ws.onmessage` with a wrapper that reroutes E2EE DM frames, logs each
 * unknown cmd once (plus its payload shape / server error when ZALO_WS_TRACE=1) and
 * then delegates to zca-js's original handler. Idempotent per websocket; a no-op
 * when the listener has no socket or no handler yet.
 *
 * @param listener the zca-js Listener (reads its private `ws` and `cipherKey` fields)
 */
export function installFrameTap(listener: unknown, onCall?: (signal: ZaloCallSignal) => void): void {
  const ws = (listener as { ws?: WsLike | null }).ws;
  if (!ws || tappedSockets.has(ws) || typeof ws.onmessage !== 'function') return;
  tappedSockets.add(ws);
  const original = ws.onmessage;
  ws.onmessage = (event) => {
    const { data } = event;
    if (!(data instanceof Buffer)) return original.call(ws, event);
    const header = readHeader(data);
    if (TRACE && header) console.log(`[zalo:ws] cmd=${header.cmd} sub=${header.subCmd} bytes=${data.byteLength}`);
    if (header && !KNOWN_CMDS.has(header.cmd)) {
      if (!reportedCmds.has(header.cmd)) {
        reportedCmds.add(header.cmd);
        console.log(`[zalo] unhandled ws cmd ${header.cmd} (subCmd ${header.subCmd}) — not bridged`);
      }
      // traced: the shape of every unknown frame, so a rare push (e.g. a ringing call) is caught
      if (TRACE) {
        const cipherKey = (listener as { cipherKey?: string }).cipherKey;
        void (async () =>
          JSON.parse(data.subarray(HEADER_BYTES).toString('utf8')) as { data?: unknown; encrypt?: unknown })()
          .then((body) => decodePayload(body, cipherKey))
          .then((decoded) => {
            console.log(`[zalo:ws] cmd ${header.cmd} shape: ${describeShape(decoded)}`);
            // Server error frames carry only a code + message (no user content) — log them
            const errorFrame = decoded as {
              error_code?: unknown;
              error_message?: unknown;
              data?: { error_code?: unknown; error_message?: unknown };
            };
            if (errorFrame && typeof errorFrame === 'object' && 'error_code' in errorFrame) {
              console.log(
                `[zalo:ws] cmd ${header.cmd} error ${String(errorFrame.error_code)} "${String(errorFrame.error_message)}" / inner ${String(errorFrame.data?.error_code)} "${String(errorFrame.data?.error_message)}"`,
              );
            }
          })
          .catch((err: unknown) => console.log(`[zalo:ws] cmd ${header.cmd} undecodable: ${errorMessage(err)}`));
      }
    }
    if (header?.version === 1 && header.cmd === CONTROL_CMD && header.subCmd === 0) {
      const cipherKey = (listener as { cipherKey?: string }).cipherKey;
      void (async () =>
        JSON.parse(data.subarray(HEADER_BYTES).toString('utf8')) as { data?: unknown; encrypt?: unknown })()
        .then((body) => decodePayload(body, cipherKey))
        .then((decoded) => {
          recordFileDone(decoded);
          if (onCall) for (const signal of parseCallSignals(decoded)) onCall(signal);
          if (TRACE) for (const line of describeControls(decoded)) console.log(`[zalo:ws] control ${line}`);
        })
        .catch((err: unknown) => console.log(`[zalo:ws] control frame undecodable: ${errorMessage(err)}`));
    }
    if (header?.cmd === E2EE_DM_CMD && !reportedCmds.has(E2EE_DM_CMD)) {
      reportedCmds.add(E2EE_DM_CMD);
      console.log('[zalo] E2EE DM push (cmd 551) seen — rerouting to the DM handler');
    }
    return original.call(ws, { ...event, data: rerouteFrame(data) });
  };
}

/**
 * One line per control in a decoded cmd-601 payload: its `act_type` / `act` (protocol names)
 * and the shape of its content, never values. Used with ZALO_WS_TRACE=1 to find pushes the
 * bridge ignores, such as an incoming call while it rings.
 */
export function describeControls(decoded: unknown): string[] {
  const controls = (decoded as { data?: { controls?: unknown } } | null)?.data?.controls;
  if (!Array.isArray(controls)) return [];
  return (controls as { content?: { act_type?: unknown; act?: unknown } }[]).map((control) => {
    const content = control?.content;
    const voip = content?.act_type === 'voip';
    return `act_type=${String(content?.act_type)} act=${String(content?.act)} shape=${describeShape(content, voip ? 5 : 3, { expandJson: voip, smallInts: voip })}`;
  });
}

/**
 * The call signals (`act_type=voip` controls) in a decoded cmd-601 payload. Their `data` is a
 * JSON string; `params` and `params.extendData` inside it are JSON strings too. Controls
 * without a call id or caller are skipped.
 */
export function parseCallSignals(decoded: unknown): ZaloCallSignal[] {
  const controls = (decoded as { data?: { controls?: unknown } } | null)?.data?.controls;
  if (!Array.isArray(controls)) return [];
  const signals: ZaloCallSignal[] = [];
  for (const control of controls as { content?: { act_type?: unknown; act?: unknown; data?: unknown } }[]) {
    const content = control?.content;
    if (content?.act_type !== 'voip' || typeof content.act !== 'string') continue;
    const data = parseParams(content.data);
    const callId = data?.callId;
    const callerId = data?.uidFrom;
    if ((typeof callId !== 'string' && typeof callId !== 'number') || !callerId) continue;
    const params = parseParams(data.params);
    const extendData = parseParams(params?.extendData);
    const callerName = typeof params?.Dname === 'string' && params.Dname ? params.Dname : undefined;
    signals.push({
      act: content.act,
      callId: String(callId),
      callerId: String(callerId as string | number),
      ...(callerName ? { callerName } : {}),
      video: Number(extendData?.callType) === 1,
    });
  }
  return signals;
}

// Upload completion (`file_done` control, cmd 601). zca-js hands upload callbacks only
// `data.url`; a voice upload reports its URLs as `data.aac` / `data.amr`, so the tap
// keeps the whole `data` of each recent file_done for waitForFileDone.
const FILE_DONE_TTL_MS = 120_000;
type FileDoneData = Record<string, unknown>;
const recentFileDone = new Map<string, { data: FileDoneData; at: number }>();
const fileDoneWaiters = new Map<string, (data: FileDoneData) => void>();

/** Stores (or hands to a waiter) the data of every file_done control in a decoded cmd-601 payload. */
export function recordFileDone(decoded: unknown): void {
  const controls = (decoded as { data?: { controls?: unknown } } | null)?.data?.controls;
  if (!Array.isArray(controls)) return;
  const now = Date.now();
  for (const [fileId, entry] of recentFileDone) if (now - entry.at > FILE_DONE_TTL_MS) recentFileDone.delete(fileId);
  for (const control of controls as { content?: { act_type?: unknown; fileId?: unknown; data?: unknown } }[]) {
    const content = control?.content;
    if (content?.act_type !== 'file_done' || content.fileId == null) continue;
    const fileId = String(content.fileId);
    const data = content.data && typeof content.data === 'object' ? (content.data as FileDoneData) : {};
    const waiter = fileDoneWaiters.get(fileId);
    if (waiter) {
      fileDoneWaiters.delete(fileId);
      waiter(data);
    } else recentFileDone.set(fileId, { data, at: now });
  }
}

/**
 * Resolves with the `data` of the file_done control for an upload (already seen or still
 * to come). Needs installFrameTap on the live listener.
 *
 * @throws after `timeoutMs` without a file_done for `fileId`
 */
export function waitForFileDone(fileId: string, timeoutMs: number): Promise<FileDoneData> {
  const seen = recentFileDone.get(fileId);
  if (seen) {
    recentFileDone.delete(fileId);
    return Promise.resolve(seen.data);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      fileDoneWaiters.delete(fileId);
      reject(new Error(`no file_done for upload ${fileId} within ${timeoutMs} ms`));
    }, timeoutMs);
    fileDoneWaiters.set(fileId, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}
