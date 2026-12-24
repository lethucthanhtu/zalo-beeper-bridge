// Ephemeral signals: Zalo seen/typing/reactions → ghost receipts, typing and reactions in
// Matrix, and the owner's Beeper read receipts / typing → "seen" / typing on Zalo.
// Beeper's own privacy settings decide what is mirrored: with "send typing notifications"
// off it sends no m.typing, with read receipts off only private ones (not m.read).
import type { Intent } from 'matrix-appservice-bridge';
import type { EchoSuppressor } from './echo-suppressor.ts';
import type { MappingStore } from './mapping-store.ts';
import { rememberBridgedEvent, ownerEventMarkers, type BridgedEvents } from './self-bridge.ts';
import type { PuppetRegistry } from './puppet-registry.ts';
import { isKnownZaloIcon, zaloToEmoji } from '../zalo/reaction-map.ts';
import type { ZaloClient } from '../zalo/zalo-client.ts';
import type { ZaloReactionEvent, ZaloSeenEvent, ZaloTypingEvent } from '../zalo/types.ts';
import { errorMessage } from '../error-message.ts';

/** A ghost's typing indicator is cleared after this long without a new typing event. */
const TYPING_STOP_MS = 8_000;

/** How an inbound Zalo reaction ended; the last field of the `[reaction] in …` log line. */
type ReactionOutcome = 'posted' | 'removed' | 'no-uid' | 'no-target' | 'dup' | 'echo' | 'failed';

/** What PresenceHandler needs to mirror the owner's own phone reactions as the owner. */
export type PresenceOwnerDeps = {
  /** Double-puppet intent of the owner (lazy: the appservice must be up first). */
  ownerIntent: () => Intent;
  /** Event ids the bridge posted as the owner (OutboundHandler skips them). */
  bridgedEventIds: BridgedEvents;
  /** Bridge id (`sh-zalo`), the double-puppet source on events posted as the owner. */
  bridgeId: string;
  /** Recognises Zalo's echo of a reaction removal made in Beeper. */
  echo: EchoSuppressor;
};

/** Mirrors read receipts, typing indicators and reactions between Zalo and Matrix portals. */
export class PresenceHandler {
  private readonly store: MappingStore;
  private readonly puppets: PuppetRegistry;
  /** own Zalo uid — group seenUids can include it; a ghost of the OWNER must never join */
  private readonly getOwnZaloId: () => string | null;
  /** auto-stop timers keyed by roomId|uid so repeated typing events extend, not stack */
  private readonly typingTimers = new Map<string, NodeJS.Timeout>();

  private readonly zalo: ZaloClient;
  private readonly ownerUserId: string;
  private readonly owner: PresenceOwnerDeps;

  /**
   * @param store - Portal and message mappings.
   * @param puppets - Ghost intents for Zalo users.
   * @param zalo - Zalo client, used to send seen/typing to Zalo.
   * @param ownerUserId - Owner's Matrix ID (whose receipts/typing are mirrored to Zalo).
   * @param getOwnZaloId - Own Zalo uid (null while logged out).
   * @param owner - What mirroring the owner's own phone reactions needs.
   */
  constructor(
    store: MappingStore,
    puppets: PuppetRegistry,
    zalo: ZaloClient,
    ownerUserId: string,
    getOwnZaloId: () => string | null,
    owner: PresenceOwnerDeps,
  ) {
    this.owner = owner;
    this.store = store;
    this.puppets = puppets;
    this.zalo = zalo;
    this.ownerUserId = ownerUserId;
    this.getOwnZaloId = getOwnZaloId;
  }

  /**
   * Owner read a portal in Beeper → mark seen on Zalo (m.receipt EDU).
   * Does nothing when the room is not a portal, the owner has no `m.read` receipt in the EDU,
   * or the read event has no seen target with cliMsgId + senderId.
   *
   * @param roomId - Room the receipt EDU belongs to.
   * @param content - EDU content: `{ [eventId]: { 'm.read': { [userId]: ... } } }`.
   * @throws Errors from `zalo.sendSeen`.
   */
  async handleOwnerReceipt(roomId: string, content: Record<string, unknown>): Promise<void> {
    const portal = this.store.getPortalByRoom(roomId);
    if (!portal) return;
    // Find the most recent read event id belonging to the owner
    let readEventId: string | null = null;
    for (const [eventId, receipts] of Object.entries(content)) {
      const readBy = (receipts as { 'm.read'?: Record<string, unknown> })['m.read'];
      if (readBy && this.ownerUserId in readBy) readEventId = eventId;
    }
    if (!readEventId) return;
    const target = this.store.getSeenTargetByEventId(readEventId);
    if (!target?.cliMsgId || !target.senderId) return;
    await this.zalo.sendSeen(
      portal.thread_id,
      portal.thread_type,
      target.zaloMsgId,
      target.cliMsgId,
      target.senderId,
      target.msgType ?? 'webchat',
    );
  }

  /**
   * Owner typing in a portal → show typing on Zalo (m.typing EDU).
   *
   * @param roomId - Room the typing EDU belongs to.
   * @param userIds - Users currently typing; nothing happens unless the owner is among them.
   */
  async handleOwnerTyping(roomId: string, userIds: string[]): Promise<void> {
    if (!userIds.includes(this.ownerUserId)) return;
    const portal = this.store.getPortalByRoom(roomId);
    if (!portal) return;
    await this.zalo.sendTyping(portal.thread_id, portal.thread_type);
  }

  /**
   * Zalo "seen" event → Matrix read receipts sent by the ghosts of the readers.
   * Skips unknown portals and messages that were never bridged; per-ghost receipt failures
   * are logged, not thrown.
   *
   * @param event - Zalo seen event (msgId, thread and, for groups, the reader uids).
   */
  async handleSeen(event: ZaloSeenEvent): Promise<void> {
    const portal = this.store.getPortalByThread(event.threadId);
    if (!portal) return;
    const eventId = this.store.getEventIdByMsgId(event.msgId);
    if (!eventId) return; // message predates the bridge or wasn't bridged

    // DM: the peer (thread id) saw it; group: exactly the uids Zalo reports.
    // Never emit a receipt for the owner's own uid — that would join an
    // owner-doppelganger ghost into the room ("seen by @sh-zalo_<own-uid>").
    const ownId = this.getOwnZaloId();
    const readerUids = (event.threadType === 'user' ? [event.threadId] : event.seenUids).filter(
      (uid) => String(uid) !== ownId && uid !== '',
    );
    for (const uid of readerUids) {
      await this.puppets
        .intentFor(uid)
        .sendReadReceipt(portal.room_id, eventId)
        .catch((err: unknown) => console.warn(`read receipt ${uid}@${portal.room_id} failed:`, errorMessage(err)));
    }
  }

  /**
   * Inbound reaction (Zalo→Beeper). A contact's reaction is posted by their ghost; the
   * owner's own reaction made on the phone is posted AS the owner (double puppet, marked
   * so it is not sent back). Every bridged reaction is recorded so a removal (Zalo sends
   * an empty icon, meaning "all of this user's reactions on the message") can redact it.
   * Echoes of reactions made in Beeper are recognised by the stored row (same icon) and,
   * for removals, by the EchoSuppressor guard. Matrix failures are logged, not thrown.
   * Every call writes one `[reaction] in …` diagnostic line (flags and outcome only).
   *
   * @param event - Zalo reaction event.
   * @throws Errors from `puppets.ensurePuppet` (ghost registration/profile).
   */
  async handleReaction(event: ZaloReactionEvent): Promise<void> {
    const ownId = this.getOwnZaloId();
    const isOwn = event.isSelf || (ownId !== null && event.senderId === ownId);
    const senderId = isOwn ? ownId : event.senderId;
    // One line per reaction, no ids/names/icons: tells where an owner's reaction is lost
    let via: 'gmsg' | 'cli' | 'none' = 'none';
    const outcome = (result: ReactionOutcome): void => {
      const icon = !event.icon ? 'remove' : isKnownZaloIcon(event.icon) ? 'known' : 'unknown';
      console.log(
        `[reaction] in group=${event.threadType === 'group' ? 1 : 0} self=${event.isSelf ? 1 : 0}` +
          ` own=${isOwn ? 1 : 0} icon=${icon} outcome=${result} via=${via}`,
      );
    };
    if (!senderId) return outcome('no-uid'); // own reaction while our uid is unknown — can't attribute it
    // Target: the global msgId first; the phone app sends none ("0"), so then the client msgId
    // within the portal (only when it names exactly one message)
    let target: { eventId: string; roomId: string } | null = null;
    let targetMsgId = '';
    const byGlobalId = event.targetMsgId ? this.store.getEventByZaloMsgId(event.targetMsgId) : null;
    if (byGlobalId?.eventId) {
      target = { eventId: byGlobalId.eventId, roomId: byGlobalId.roomId };
      targetMsgId = event.targetMsgId ?? ''; // set whenever byGlobalId is
      via = 'gmsg';
    } else if (event.targetCliMsgId && (!event.targetMsgId || byGlobalId)) {
      // Fall back only when the global id is absent or its row has no Matrix event yet; a real
      // global id we do not know means another message, so it must not be guessed from cMsgID
      const portal = this.store.getPortalByThread(event.threadId);
      const row = portal ? this.store.getMessageByCliMsgId(portal.room_id, event.targetCliMsgId) : null;
      if (row?.event_id) {
        target = { eventId: row.event_id, roomId: row.room_id };
        targetMsgId = row.zalo_msg_id;
        via = 'cli';
      }
    }
    if (!target) return outcome('no-target'); // reacted-to message not bridged
    const existing = this.store.getReactions(targetMsgId, senderId);

    if (!event.icon) {
      // Echo of a removal made in Beeper: the rows were already dropped there
      if (isOwn && this.owner.echo.consumeReactionRemoval(event.threadId, targetMsgId)) return outcome('echo');
      const intent = isOwn ? this.owner.ownerIntent() : this.puppets.intentFor(senderId);
      for (const row of existing) {
        this.store.deleteReaction(row.event_id); // first: the redaction echoes to OutboundHandler
        await intent.matrixClient
          .redactEvent(row.room_id, row.event_id, 'Reaction removed on Zalo')
          .catch((err: unknown) => console.warn(`reaction redact ${row.event_id} failed:`, errorMessage(err)));
      }
      return outcome('removed');
    }
    // Already shown (echo of a Beeper reaction, or a replayed event)
    if (existing.some((row) => row.zalo_icon === event.icon)) return outcome('dup');
    const content: Record<string, unknown> = {
      'm.relates_to': { rel_type: 'm.annotation', event_id: target.eventId, key: zaloToEmoji(event.icon) },
    };
    let eventId: string;
    try {
      if (isOwn) {
        Object.assign(content, ownerEventMarkers(this.owner.bridgeId));
        ({ event_id: eventId } = await this.owner.ownerIntent().sendEvent(target.roomId, 'm.reaction', content));
        rememberBridgedEvent(this.owner.bridgedEventIds, eventId);
      } else {
        // ensurePuppet so the reacting ghost has a name + avatar (they may not have messaged yet)
        const intent = await this.puppets.ensurePuppet(event.senderId, event.senderName);
        ({ event_id: eventId } = await intent.sendEvent(target.roomId, 'm.reaction', content));
      }
    } catch (err) {
      console.warn('inbound reaction failed:', errorMessage(err));
      return outcome('failed');
    }
    this.store.recordReaction({
      event_id: eventId,
      room_id: target.roomId,
      target_msg_id: targetMsgId,
      sender_id: senderId,
      zalo_icon: event.icon,
    });
    outcome('posted');
  }

  /**
   * Zalo typing event → the sender's ghost shows typing in the portal, auto-cleared after
   * TYPING_STOP_MS (Zalo sends no "stopped typing"). A new event for the same room/user resets
   * the timer. Matrix typing errors are swallowed (typing is cosmetic).
   *
   * @param event - Zalo typing event.
   */
  async handleTyping(event: ZaloTypingEvent): Promise<void> {
    if (event.uid === this.getOwnZaloId()) return;
    const portal = this.store.getPortalByThread(event.threadId);
    if (!portal) return;
    const intent = this.puppets.intentFor(event.uid);
    const timerKey = `${portal.room_id}|${event.uid}`;

    await intent.sendTyping(portal.room_id, true).catch(() => undefined);
    const existingTimer = this.typingTimers.get(timerKey);
    if (existingTimer) clearTimeout(existingTimer);
    this.typingTimers.set(
      timerKey,
      setTimeout(() => {
        this.typingTimers.delete(timerKey);
        void intent.sendTyping(portal.room_id, false).catch(() => undefined);
      }, TYPING_STOP_MS),
    );
  }
}
