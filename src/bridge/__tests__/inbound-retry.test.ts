import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EchoSuppressor } from '../echo-suppressor.ts';
import { InboundHandler } from '../inbound-handler.ts';
import { MappingStore } from '../mapping-store.ts';
import { installOriginTimestamp, type TimestampedClient } from '../../matrix/origin-ts.ts';
import type { ZaloMessage } from '../../zalo/types.ts';

const ROOM = '!r:x';

function setup() {
  const store = new MappingStore(':memory:');
  store.insertPortal({ thread_id: 't1', thread_type: 'user', room_id: ROOM, name: null });
  const sent: Record<string, unknown>[] = [];
  const state = { down: false };
  const send = async (_room: string, content: Record<string, unknown>) => {
    if (state.down) throw new Error('Failed to join room');
    sent.push(content);
    return { event_id: `$ev${sent.length}` };
  };
  const intent = {
    opts: {},
    uploadContent: vi.fn(async () => 'mxc://hs/1'),
    sendEvent: (room: string, _type: string, content: Record<string, unknown>) => send(room, content),
    sendMessage: send,
    matrixClient: { redactEvent: vi.fn(async () => '$redaction') },
  };
  const echo = new EchoSuppressor();
  const onInboundFailure = vi.fn();
  const handler = new InboundHandler({
    bridge: { getIntent: () => intent },
    store,
    puppets: {
      ensurePuppet: vi.fn(async () => intent),
      intentFor: vi.fn(() => intent),
      mxidFor: (uid: string) => `@zalo_${uid}:x`,
    },
    portals: { getOrCreatePortal: vi.fn(async () => store.getPortalByThread('t1')), ensureGhostInRoom: vi.fn() },
    echo,
    ownerUserId: '@owner:x',
    mediaMaxBytes: 1 << 20,
    resolveGroupName: async () => null,
    resolveStickerUrl: async () => null,
    getOwnZaloId: () => 'me',
    bridgedEventIds: new Set<string>(),
    onInboundFailure,
  } as never);
  return { store, sent, state, echo, handler, intent, onInboundFailure };
}

function text(overrides: Partial<ZaloMessage> = {}): ZaloMessage {
  return {
    msgId: 'm1',
    threadId: 't1',
    threadType: 'user',
    senderId: 't1',
    timestamp: 1,
    isSelf: false,
    content: { kind: 'text', text: 'hi' },
    ...overrides,
  } as ZaloMessage;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('InboundHandler retry of failed messages', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('keeps a message that could not be posted and reports it', async () => {
    const { store, state, handler, onInboundFailure } = setup();
    state.down = true;
    handler.handle(text());
    await settle();
    expect(store.getInboundFailure('m1')?.msg).toEqual(text());
    expect(onInboundFailure).toHaveBeenCalledWith('m1', expect.any(Number));
  });

  it('posts the kept message once and forgets it', async () => {
    const { store, sent, state, handler } = setup();
    state.down = true;
    handler.handle(text());
    await settle();
    state.down = false;
    expect(await handler.retryFailed('m1')).toEqual({ status: 'posted' });
    expect(sent.map((content) => content.body)).toEqual(['hi']);
    expect(store.hasMessage('m1')).toBe(true);
    expect(store.getInboundFailure('m1')).toBeNull();
    expect(await handler.retryFailed('m1')).toEqual({ status: 'closed' });
    expect(sent).toHaveLength(1);
  });

  it('keeps the message when the retry fails too', async () => {
    const { store, state, handler } = setup();
    state.down = true;
    handler.handle(text());
    await settle();
    expect(await handler.retryFailed('m1')).toEqual({ status: 'failed', error: 'Failed to join room' });
    expect(store.getInboundFailure('m1')).not.toBeNull();
  });

  it('forgets the kept message when a catch-up replay posts it first', async () => {
    const { store, state, handler } = setup();
    state.down = true;
    handler.handle(text());
    await settle();
    state.down = false;
    handler.handle(text());
    await settle();
    expect(store.getInboundFailure('m1')).toBeNull();
  });

  it('never posts a message that was recalled while it waited', async () => {
    const { store, sent, state, handler } = setup();
    state.down = true;
    handler.handle(text());
    await settle();
    handler.handle(text({ msgId: 'd1', content: { kind: 'delete', msgIds: ['m1'] } as never }));
    await settle();
    state.down = false;
    expect(store.getInboundFailure('m1')).toBeNull();
    expect(await handler.retryFailed('m1')).toEqual({ status: 'closed' });
    expect(sent).toHaveLength(0);
  });

  it('does not take a retried own message for the echo of one sent from Beeper', async () => {
    const { store, sent, state, echo, handler } = setup();
    const own = text({ isSelf: true, senderId: 'me' });
    state.down = true;
    handler.handle(own);
    await settle();
    state.down = false;
    // the same text sent from Beeper afterwards arms the guard
    const guard = vi.spyOn(echo, 'consume').mockReturnValue(true);
    expect(await handler.retryFailed('m1')).toEqual({ status: 'posted' });
    expect(guard).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(store.hasMessage('m1')).toBe(true);
  });

  it('forgets a recalled message even when its thread has no portal yet', async () => {
    const { store, handler } = setup();
    store.recordInboundFailure(text({ threadId: 't2' }), 'x', 1);
    handler.handle(text({ msgId: 'd1', threadId: 't2', content: { kind: 'recall', msgIds: ['m1'] } as never }));
    await settle();
    expect(store.getInboundFailure('m1')).toBeNull();
  });

  it('repeats the transaction id and send time when only the response of a send was lost', async () => {
    const { handler, intent } = setup();
    const requests: { path: string; qs: unknown }[] = [];
    const client: TimestampedClient = {
      sendRawEvent: async () => '$plain',
      doRequest: async (_method, path, qs) => {
        requests.push({ path, qs });
        if (requests.length === 1) throw new Error('ETIMEDOUT');
        return { event_id: '$ev' };
      },
    };
    installOriginTimestamp(client);
    intent.sendMessage = async (room, content) => ({
      event_id: await client.sendRawEvent(room, 'm.room.message', content),
    });
    handler.handle(text());
    await settle();
    expect(await handler.retryFailed('m1')).toEqual({ status: 'posted' });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.path).toContain('/zalo-m1-0');
    expect(requests[1]).toEqual(requests[0]);
    expect(requests[1]!.qs).toEqual({ ts: 1 });
  });

  it('sends a media failure notice under its own transaction id', async () => {
    const { handler, intent } = setup();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('', { status: 503 }));
    const paths: string[] = [];
    const client: TimestampedClient = {
      sendRawEvent: async () => '$plain',
      doRequest: async (_method, path) => {
        paths.push(path);
        return { event_id: '$notice' };
      },
    };
    installOriginTimestamp(client);
    intent.sendMessage = async (room, content) => ({
      event_id: await client.sendRawEvent(room, 'm.room.message', content),
    });
    handler.handle(text({ content: { kind: 'photo', url: 'https://p.zdn.vn/a.png' } as never }));
    await vi.waitFor(() => expect(paths).toHaveLength(1), { timeout: 4000 });
    // a retry must not reuse the notice's id for the media itself
    expect(paths[0]).toContain('/zalo-m1.notice-0');
  });
});
