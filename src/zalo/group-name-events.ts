// Zalo group rename -> ZaloGroupRenameEvent. A rename arrives as `group_event` of type `update`
// (or `update_setting`), whose data carries the group's new name (TGroupEventBase.groupName).
// Plain strings are used instead of the zca-js enums: this module must stay free of runtime imports.
import { asId, asRecord } from '../util.ts';
import type { ZaloGroupRenameEvent } from './types.ts';

/**
 * Group `update` / `update_setting` with a name -> rename event. Other group events and
 * events without a usable name are not renames.
 *
 * @param event raw zca-js GroupEvent
 * @returns null when the event is not a rename or its payload is malformed
 */
export function normalizeGroupRenameEvent(event: unknown): ZaloGroupRenameEvent | null {
  const raw = asRecord(event);
  const data = asRecord(raw?.data);
  if (!raw || !data) return null;
  if (raw.type !== 'update' && raw.type !== 'update_setting') return null;
  const name = typeof data.groupName === 'string' ? data.groupName.trim() : '';
  if (!name) return null;
  const threadId = asId(raw.threadId) ?? asId(data.groupId);
  if (!threadId) return null;
  return { threadId, name, isSelf: raw.isSelf === true };
}
