import { describe, expect, it, vi } from 'vitest';
import { installOriginTimestamp, withOriginTimestamp, type TimestampedClient } from '../origin-ts.ts';

const makeProto = () => {
  const original = vi.fn(async (_r: string, _t: string, _c: unknown) => '$plain');
  const doRequest = vi.fn(async (_m: string, _p: string, _qs: Record<string, unknown> | null, _b: unknown) => ({
    event_id: '$massaged',
  }));
  const proto = { sendRawEvent: original, doRequest } as TimestampedClient;
  return { proto, original, doRequest };
};

describe('installOriginTimestamp', () => {
  it('sends plainly outside withOriginTimestamp', async () => {
    const { proto, original, doRequest } = makeProto();
    installOriginTimestamp(proto);
    await expect(proto.sendRawEvent('!r:x', 'm.room.message', { body: 'hi' })).resolves.toBe('$plain');
    expect(original).toHaveBeenCalledOnce();
    expect(doRequest).not.toHaveBeenCalled();
  });

  it('passes the original timestamp as ?ts= inside withOriginTimestamp, across awaits', async () => {
    const { proto, original, doRequest } = makeProto();
    installOriginTimestamp(proto);
    const ts = Date.now() - 3_600_000;
    const eventId = await withOriginTimestamp(ts, async () => {
      await Promise.resolve();
      return proto.sendRawEvent('!r:x', 'm.room.message', { body: 'hi' });
    });
    expect(eventId).toBe('$massaged');
    expect(original).not.toHaveBeenCalled();
    const [method, path, qs, body] = doRequest.mock.calls[0]!;
    expect(method).toBe('PUT');
    expect(path).toMatch(/^\/_matrix\/client\/v3\/rooms\/!r%3Ax\/send\/m\.room\.message\/[^/]+$/);
    expect(qs).toEqual({ ts });
    expect(body).toEqual({ body: 'hi' });
  });

  it('uses a fresh transaction id per send', async () => {
    const { proto, doRequest } = makeProto();
    installOriginTimestamp(proto);
    await withOriginTimestamp(1_700_000_000_000, async () => {
      await proto.sendRawEvent('!r:x', 'm.room.message', {});
      await proto.sendRawEvent('!r:x', 'm.room.message', {});
    });
    expect(doRequest.mock.calls[0]![1]).not.toBe(doRequest.mock.calls[1]![1]);
  });

  it('never stamps a time in the future (clock skew) and ignores invalid timestamps', async () => {
    const { proto, original, doRequest } = makeProto();
    installOriginTimestamp(proto);
    await withOriginTimestamp(Date.now() + 60_000, () => proto.sendRawEvent('!r:x', 'm.room.message', {}));
    expect(original).toHaveBeenCalledOnce();
    await withOriginTimestamp(Number.NaN, () => proto.sendRawEvent('!r:x', 'm.room.message', {}));
    await withOriginTimestamp(0, () => proto.sendRawEvent('!r:x', 'm.room.message', {}));
    expect(original).toHaveBeenCalledTimes(3);
    expect(doRequest).not.toHaveBeenCalled();
  });

  it('restores the original sendRawEvent', async () => {
    const { proto, original } = makeProto();
    const restore = installOriginTimestamp(proto);
    restore();
    expect(proto.sendRawEvent).toBe(original);
  });

  it('reuses the transaction id of a failed send, so a retry cannot post twice', async () => {
    const { proto, doRequest } = makeProto();
    const restore = installOriginTimestamp(proto);
    doRequest.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    const send = () => withOriginTimestamp(1000, () => proto.sendRawEvent('!r:x', 'm.room.message', {}), 'm1');
    await expect(send()).rejects.toThrow('ETIMEDOUT');
    await send();
    restore();
    const paths = doRequest.mock.calls.map((call) => call[1]);
    expect(paths[0]).toContain('/zalo-m1-0');
    expect(paths[1]).toBe(paths[0]);
  });

  it('gives each successful send of one message its own transaction id', async () => {
    const { proto, doRequest } = makeProto();
    const restore = installOriginTimestamp(proto);
    await withOriginTimestamp(
      1000,
      async () => {
        await proto.sendRawEvent('!r:x', 'm.room.message', {});
        await proto.sendRawEvent('!r:x', 'm.room.message', {});
      },
      'm1',
    );
    restore();
    const paths = doRequest.mock.calls.map((call) => String(call[1]));
    expect(paths[0]).toMatch(/zalo-m1-0$/);
    expect(paths[1]).toMatch(/zalo-m1-1$/);
  });

  it('keeps the stable transaction id but sends no ts when the timestamp is unusable', async () => {
    const { proto, doRequest } = makeProto();
    const restore = installOriginTimestamp(proto);
    await withOriginTimestamp(Number.NaN, () => proto.sendRawEvent('!r:x', 'm.room.message', {}), 'm1');
    restore();
    expect(doRequest.mock.calls[0]![1]).toContain('/zalo-m1-0');
    expect(doRequest.mock.calls[0]![2]).toBeNull();
  });
});
