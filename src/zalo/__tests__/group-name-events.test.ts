import { describe, expect, it } from 'vitest';
import { normalizeGroupRenameEvent } from '../group-name-events.ts';

// Synthetic fixtures shaped after the zca-js GroupEvent type definitions (TGroupEventBase).
const groupEvent = (type: string, data: Record<string, unknown>, isSelf = false) => ({
  type,
  act: type,
  threadId: 'g1',
  isSelf,
  data: { groupId: 'g1', sourceId: 'u2', groupName: 'New name', ...data },
});

describe('normalizeGroupRenameEvent', () => {
  it.each(['update', 'update_setting'])('maps a %s event by another member to a rename', (type) => {
    expect(normalizeGroupRenameEvent(groupEvent(type, {}))).toEqual({
      threadId: 'g1',
      name: 'New name',
      isSelf: false,
    });
  });

  it('flags a rename done by the bridged account', () => {
    expect(normalizeGroupRenameEvent(groupEvent('update', {}, true))).toEqual({
      threadId: 'g1',
      name: 'New name',
      isSelf: true,
    });
  });

  it('trims the new name', () => {
    expect(normalizeGroupRenameEvent(groupEvent('update', { groupName: '  Team  ' }))?.name).toBe('Team');
  });

  it('falls back to data.groupId when the event has no threadId', () => {
    const event = { ...groupEvent('update', {}), threadId: undefined };
    expect(normalizeGroupRenameEvent(event)?.threadId).toBe('g1');
  });

  it.each(['join', 'leave', 'update_avatar', 'new_pin_topic', 'update_board'])('ignores a %s event', (type) => {
    expect(normalizeGroupRenameEvent(groupEvent(type, {}))).toBeNull();
  });

  it.each(['', '   ', undefined, 42])('ignores an update without a usable name (%j)', (groupName) => {
    expect(normalizeGroupRenameEvent(groupEvent('update', { groupName }))).toBeNull();
  });

  it('ignores malformed events', () => {
    expect(normalizeGroupRenameEvent(null)).toBeNull();
    expect(normalizeGroupRenameEvent({ type: 'update', threadId: 'g1' })).toBeNull();
    expect(normalizeGroupRenameEvent({ type: 'update', data: { groupName: 'x' } })).toBeNull();
  });
});
