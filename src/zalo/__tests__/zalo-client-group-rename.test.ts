import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { ZaloGroupRenameEvent } from '../types.ts';
import { ZaloClient } from '../zalo-client.ts';

describe('ZaloClient group rename events', () => {
  it('re-emits a group update with a name as group-rename and ignores other group events', () => {
    const listener = new EventEmitter();
    const client = new ZaloClient({ credsPath: 'unused-rename-test.json', messagesPerMinute: 600, burst: 10 });
    (client as unknown as { api: unknown }).api = { listener };
    (client as unknown as { listenerManager: unknown }).listenerManager = { start: vi.fn() };
    const renames: ZaloGroupRenameEvent[] = [];
    client.on('group-rename', (event) => renames.push(event));
    client.startListening();

    listener.emit('group_event', {
      type: 'update',
      act: 'update',
      threadId: 'g1',
      isSelf: true,
      data: { groupId: 'g1', sourceId: 'u1', groupName: 'New name' },
    });
    listener.emit('group_event', { type: 'join', threadId: 'g1', isSelf: false, data: { groupName: 'Ignored' } });
    expect(renames).toEqual([{ threadId: 'g1', name: 'New name', isSelf: true }]);
  });
});
