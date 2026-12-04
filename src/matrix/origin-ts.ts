// Appservice timestamp massaging: events sent inside `withOriginTimestamp` carry the Zalo
// message's own time (`?ts=` on the send request, honoured for appservice users by Synapse
// and hungryserv, as mautrix bridges do). Without it, messages replayed by the catch-up after
// a restart all show the time the bridge posted them instead of the time they were sent.
import { AsyncLocalStorage } from 'node:async_hooks';

const originTs = new AsyncLocalStorage<number>();

/**
 * Runs `fn` so that every Matrix event it sends (through the patched `sendRawEvent`) is
 * timestamped `ts`.
 *
 * @param ts - Original send time, unix ms.
 * @param fn - The work whose sends get the timestamp.
 * @returns What `fn` returns.
 */
export function withOriginTimestamp<T>(ts: number, fn: () => T): T {
  return originTs.run(ts, fn);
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
 * timestamp sends plainly (the homeserver's time).
 *
 * @param proto - `MatrixClient.prototype` (shared by all intents of the bridge library).
 * @returns A function that restores the original `sendRawEvent`.
 */
export function installOriginTimestamp(proto: TimestampedClient): () => void {
  const original = proto.sendRawEvent;
  proto.sendRawEvent = async function (this: TimestampedClient, roomId: string, type: string, content: unknown) {
    const ts = originTs.getStore();
    if (ts === undefined || !Number.isFinite(ts) || ts <= 0 || ts > Date.now())
      return original.call(this, roomId, type, content);
    const txnId = `${Date.now()}__ts${++txnCounter}`;
    const path =
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/` +
      `${encodeURIComponent(type)}/${encodeURIComponent(txnId)}`;
    const response = (await this.doRequest('PUT', path, { ts }, content)) as { event_id: string };
    return response.event_id;
  };
  return () => {
    proto.sendRawEvent = original;
  };
}
