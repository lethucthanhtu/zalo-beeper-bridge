// Appservice timestamp massaging: events sent inside `withOriginTimestamp` carry the Zalo
// message's own time (`?ts=` on the send request, honoured for appservice users by Synapse
// and hungryserv, as mautrix bridges do). Without it, messages replayed by the catch-up after
// a restart all show the time the bridge posted them instead of the time they were sent.
import { AsyncLocalStorage } from 'node:async_hooks';

/** One `withOriginTimestamp` run; `sent` counts its successful sends. */
type OriginScope = { ts: number; txnKey?: string; sent: number };

const originTs = new AsyncLocalStorage<OriginScope>();

/**
 * Runs `fn` so that every Matrix event it sends (through the patched `sendRawEvent`) is
 * timestamped `ts`.
 *
 * @param ts - Original send time, unix ms.
 * @param fn - The work whose sends get the timestamp.
 * @param txnKey - Unique per Zalo message. When given, the sends use transaction ids derived
 *   from it, so running the same work again after a failure repeats the same ids and the
 *   homeserver drops a send that had in fact arrived (only its response was lost).
 * @returns What `fn` returns.
 */
export function withOriginTimestamp<T>(ts: number, fn: () => T, txnKey?: string): T {
  return originTs.run({ ts, txnKey, sent: 0 }, fn);
}

/**
 * Runs one named step of the surrounding {@link withOriginTimestamp} work with transaction ids
 * of its own. Use it when a retry can skip sends that already succeeded: numbering alone would
 * then give a later send the id of an earlier one, and the homeserver would drop it.
 * Outside such work it only runs `fn`.
 *
 * @param step - Names the send, content included when that can differ between tries.
 * @param fn - The work of this step.
 * @param atMessageTime - False when the message's time is not the time of this send (it is
 *   left out then).
 * @returns What `fn` returns.
 */
export function withOriginStep<T>(step: string, fn: () => T, atMessageTime: boolean): T {
  const scope = originTs.getStore();
  if (!scope) return fn();
  const txnKey = scope.txnKey === undefined ? undefined : `${scope.txnKey}-${step}`;
  return originTs.run({ ts: atMessageTime ? scope.ts : 0, txnKey, sent: 0 }, fn);
}

/** The `MatrixClient` methods {@link installOriginTimestamp} uses. */
export type TimestampedClient = {
  sendRawEvent(roomId: string, type: string, content: unknown): Promise<string>;
  doRequest(method: string, path: string, qs: Record<string, unknown> | null, body: unknown): Promise<unknown>;
};

let txnCounter = 0;

/**
 * Makes `sendRawEvent` (which `sendEvent`, `sendMessage` and the encrypted send all end in)
 * pass `?ts=` when called inside {@link withOriginTimestamp}. A missing, invalid or future
 * timestamp is left out (the homeserver's time).
 *
 * @param proto - `MatrixClient.prototype` (shared by all intents of the bridge library).
 * @returns A function that restores the original `sendRawEvent`.
 */
export function installOriginTimestamp(proto: TimestampedClient): () => void {
  const original = proto.sendRawEvent;
  proto.sendRawEvent = async function (this: TimestampedClient, roomId: string, type: string, content: unknown) {
    const scope = originTs.getStore();
    if (!scope) return original.call(this, roomId, type, content);
    const { ts, txnKey } = scope;
    const usable = Number.isFinite(ts) && ts > 0 && ts <= Date.now();
    if (!usable && txnKey === undefined) return original.call(this, roomId, type, content);
    const txnId = txnKey === undefined ? `${Date.now()}__ts${++txnCounter}` : `zalo-${txnKey}-${scope.sent}`;
    const path =
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/` +
      `${encodeURIComponent(type)}/${encodeURIComponent(txnId)}`;
    const response = (await this.doRequest('PUT', path, usable ? { ts } : null, content)) as { event_id: string };
    scope.sent++;
    return response.event_id;
  };
  return () => {
    proto.sendRawEvent = original;
  };
}
