import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ZaloReactionEvent } from '../types.ts';
import { ZaloClient } from '../zalo-client.ts';

function startedClient() {
  const listener = new EventEmitter();
  const client = new ZaloClient({ credsPath: 'unused-reaction-test.json', messagesPerMinute: 600, burst: 10 });
  (client as unknown as { api: unknown }).api = { listener };
  (client as unknown as { listenerManager: unknown }).listenerManager = { start: vi.fn() };
  const reactions: ZaloReactionEvent[] = [];
  client.on('reaction', (event) => reactions.push(event));
  client.startListening();
  return { listener, reactions };
}

describe('ZaloClient reaction events', () => {
  afterEach(() => vi.restoreAllMocks());

  it('re-emits a reaction with a target message and sender', () => {
    const { listener, reactions } = startedClient();
    listener.emit('reaction', {
      threadId: 'g1',
      isGroup: true,
      isSelf: true,
      data: { uidFrom: 'u1', content: { rIcon: '/-heart', rMsg: [{ gMsgID: 'm1' }] } },
    });
    expect(reactions).toEqual([
      {
        threadId: 'g1',
        threadType: 'group',
        senderId: 'u1',
        senderName: undefined,
        isSelf: true,
        targetMsgId: 'm1',
        icon: '/-heart',
      },
    ]);
  });

  it('emits the client msg id alongside the global one', () => {
    const { listener, reactions } = startedClient();
    listener.emit('reaction', {
      threadId: 'g1',
      isGroup: true,
      isSelf: true,
      data: { uidFrom: 'u1', content: { rIcon: '/-heart', rMsg: [{ gMsgID: 'm1', cMsgID: 'c1' }] } },
    });
    expect(reactions[0]).toMatchObject({ targetMsgId: 'm1', targetCliMsgId: 'c1' });
  });

  it.each(['0', 0, undefined, ''])('treats a global msg id of %j as absent and falls back to cMsgID', (gMsgID) => {
    const { listener, reactions } = startedClient();
    listener.emit('reaction', {
      threadId: 'g1',
      isGroup: true,
      isSelf: true,
      data: { uidFrom: 'u1', content: { rIcon: '/-heart', rMsg: [{ gMsgID, cMsgID: 'c1' }] } },
    });
    expect(reactions).toHaveLength(1);
    expect(reactions[0]?.targetMsgId).toBeUndefined();
    expect(reactions[0]?.targetCliMsgId).toBe('c1');
  });

  it('treats a client msg id of "0" as absent', () => {
    const { listener, reactions } = startedClient();
    listener.emit('reaction', {
      threadId: 'g1',
      isGroup: true,
      isSelf: true,
      data: { uidFrom: 'u1', content: { rIcon: '/-heart', rMsg: [{ gMsgID: 'm1', cMsgID: '0' }] } },
    });
    expect(reactions[0]?.targetMsgId).toBe('m1');
    expect(reactions[0]?.targetCliMsgId).toBeUndefined();
  });

  it('drops a reaction whose global and client msg ids are both "0"', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { listener, reactions } = startedClient();
    listener.emit('reaction', {
      threadId: 'g1',
      isGroup: true,
      isSelf: true,
      data: { uidFrom: 'u1', content: { rIcon: '/-heart', rMsg: [{ gMsgID: '0', cMsgID: '0' }] } },
    });
    expect(reactions).toEqual([]);
    expect(log.mock.calls.map((c) => String(c[0]))).toEqual(['[reaction] in dropped=no-target-id group=1 self=1']);
  });

  it('logs a drop with no ids when the reaction has no target message id', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { listener, reactions } = startedClient();
    listener.emit('reaction', {
      threadId: 'g1',
      isGroup: true,
      isSelf: true,
      data: { uidFrom: 'u1', content: { rIcon: '/-heart', rMsg: [] } },
    });
    expect(reactions).toEqual([]);
    expect(log.mock.calls.map((c) => String(c[0]))).toEqual(['[reaction] in dropped=no-target-id group=1 self=1']);
  });

  it('logs a drop when the sender uid is missing', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { listener, reactions } = startedClient();
    listener.emit('reaction', {
      threadId: 'u9',
      isGroup: false,
      isSelf: false,
      data: { content: { rIcon: '/-heart', rMsg: [{ gMsgID: 'm1' }] } },
    });
    expect(reactions).toEqual([]);
    expect(log.mock.calls.map((c) => String(c[0]))).toEqual(['[reaction] in dropped=no-target-id group=0 self=0']);
  });
});
