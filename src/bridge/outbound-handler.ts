// Outbound pipeline: owner's Matrix events in a portal room → Zalo thread.
// Handles text (+reply quote, +edit), images, reactions (+removal), and recalls.
// Guards against two echo loops:
//   1. bridge-posted events (own phone messages double-puppeted as owner) — skipped via event_id
//   2. selfListen re-delivery of what we just sent — registered with EchoSuppressor
import { imageSize } from 'image-size';
import type { Bridge, WeakEvent } from 'matrix-appservice-bridge';
import { isAdts, transcodeToAac } from './audio-remux.ts';
import type { EchoSuppressor } from './echo-suppressor.ts';
import { describeDownloadError, isTransientMediaError } from './media-content.ts';
import { downloadMatrixMedia } from './media-fetch.ts';
import { mentionsFromUserIds, parseOutboundMentions } from './mentions.ts';
import type { MappingStore, PortalRow, ReactionRow } from './mapping-store.ts';
import {
  isPollEventType,
  parsePollEnd,
  parsePollResponse,
  parsePollStart,
  POLL_END,
  POLL_RESPONSE,
} from './poll-content.ts';
import type { PuppetRegistry } from './puppet-registry.ts';
import { isOwnEcho, type BridgedEvents } from './self-bridge.ts';
import { emojiToZalo, REACTION_NONE } from '../zalo/reaction-map.ts';
import type { LinkPreviewHint, ZaloClient } from '../zalo/zalo-client.ts';
import { errorMessage } from '../error-message.ts';
import { sleep } from '../util.ts';

/** Removes the Matrix rich-reply fallback ("> <@user> quoted text" lines + blank line). */
export function stripReplyFallback(body: string): string {
  return body.replace(/^(?:>.*\n)+\n?/, '');
}

/**
 * Beeper's link preview (`com.beeper.linkpreviews`) for the link in `body`: the first entry
 * whose matched URL is in the text. Returns null when Beeper sent an empty list (no preview
 * shown, e.g. the owner removed it) and undefined when the field is absent.
 */
export function linkPreviewHint(
  content: Record<string, unknown> | undefined,
  body: string,
): LinkPreviewHint | null | undefined {
  const previews = content?.['com.beeper.linkpreviews'];
  if (!Array.isArray(previews)) return undefined;
  for (const entry of previews as Array<Record<string, unknown>>) {
    const url = [entry?.matched_url, entry?.['og:url']].find(
      (value): value is string => typeof value === 'string' && body.includes(value),
    );
    if (!url) continue;
    const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
    return { url, title: text(entry['og:title']), description: text(entry['og:description']) };
  }
  return previews.length === 0 ? null : undefined;
}

/** File extension per MIME type for outbound attachments (zca-js routes by extension). */
const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'audio/aac': 'aac',
  'application/pdf': 'pdf',
};

/**
 * Filename for sending a Matrix voice note as a Zalo voice message, or null when the
 * audio is not AAC (Zalo voice is AAC only — e.g. ogg/opus then goes out as a file).
 * AAC is recognised by mimetype (audio/mp4, x-m4a, m4a, aac) or by the bytes: an MP4
 * container (`ftyp`) → `.m4a`, a raw ADTS stream → `.aac`.
 */
export function aacVoiceFilename(mimetype: string, bytes: Buffer): `${string}.${string}` | null {
  const type = mimetype.split(';')[0]!.trim().toLowerCase();
  if (isAdts(bytes) || type === 'audio/aac' || type === 'audio/aacp') return 'voice.aac';
  const isMp4Container = bytes.subarray(4, 8).toString('latin1') === 'ftyp';
  if (isMp4Container || ['audio/mp4', 'audio/x-m4a', 'audio/m4a'].includes(type)) return 'voice.m4a';
  return null;
}

/**
 * Build a `name.ext` filename — zca-js routes attachments by extension.
 * Uses the Matrix filename hint (or the msgtype, e.g. "image") with unsafe
 * characters replaced by `_`, and keeps the hint's own extension when it has one;
 * otherwise appends the extension for `mimetype` (fallback: jpg for images, else bin).
 * @param msgtype Matrix msgtype (`m.image`, `m.video`, `m.file`, `m.audio`).
 * @param nameHint Original filename from the Matrix event, if any.
 * @param mimetype MIME type of the media (parameters such as `; codecs=` are ignored).
 */
export function buildFilename(msgtype: string, nameHint: string | undefined, mimetype: string): `${string}.${string}` {
  const base = (nameHint || msgtype.replace('m.', '')).replace(/[^a-zA-Z0-9._-]/g, '_');
  if (/\.[a-zA-Z0-9]{2,4}$/.test(base)) return base as `${string}.${string}`; // hint already has an extension
  const ext = MIME_EXT[mimetype.split(';')[0]!] ?? (msgtype === 'm.image' ? 'jpg' : 'bin');
  return `${base}.${ext}` as `${string}.${string}`;
}

/** Pauses before the second and third attempt of a vote that a network error stopped. */
const VOTE_RETRY_DELAYS_MS = [2_000, 5_000];

/** Collaborators and settings the outbound pipeline needs. */
export type OutboundHandlerDeps = {
  bridge: Bridge;
  store: MappingStore;
  /** maps mentioned ghost MXIDs back to Zalo uids */
  puppets: PuppetRegistry;
  zalo: ZaloClient;
  echo: EchoSuppressor;
  ownerUserId: string;
  mediaMaxBytes: number;
  homeserverUrl: string;
  matrixToken: string;
  /** Decrypts an attachment of an encrypted room (`content.file`); unset without encryption. */
  decryptAttachment?: (data: Buffer, file: unknown) => Buffer;
  /** event_ids the bridge must never send outbound: its own double-puppet posts
   * (shared with InboundHandler) + events already handled here (retry idempotency). */
  bridgedEventIds: BridgedEvents;
};

/**
 * Bridges the owner's Matrix activity in portal rooms to Zalo: text (with
 * replies, edits and mentions), media, reactions and recalls (redactions).
 * Delivery failures are reported back into the room as notices, never thrown.
 */
export class OutboundHandler {
  private readonly deps: OutboundHandlerDeps;
  /** Last vote per poll id; a newer vote waits for it, and it stops retrying once it is not the last. */
  private readonly lastVotes = new Map<number, Promise<void>>();

  /** @param deps Shared bridge collaborators (see OutboundHandlerDeps). */
  constructor(deps: OutboundHandlerDeps) {
    this.deps = deps;
  }

  /**
   * Returns true when the event belonged to a portal room (handled or intentionally ignored).
   * Dispatches reactions/redactions, drops anything not sent by the owner or
   * already bridged, routes media to handleMedia and sends text to Zalo.
   * Side effects: Zalo sends, echo guards armed, message rows recorded,
   * `bridgedEventIds` updated (and trimmed to 4000 once it exceeds 5000),
   * error notices posted to the room.
   * @param event Matrix event delivered to the appservice.
   * @returns False when the event is not in a portal room (caller may handle it elsewhere).
   */
  async handle(event: WeakEvent): Promise<boolean> {
    if (!event.room_id) return false;
    const portal = this.deps.store.getPortalByRoom(event.room_id);
    if (!portal) return false;

    // Reactions and redactions are owner-only signals against a bridged message
    if (event.type === 'm.reaction') return this.handleReaction(event, portal);
    if (event.type === 'm.room.redaction') return this.handleRedaction(event, portal);
    if (isPollEventType(event.type)) return this.handlePoll(event, portal);
    if (event.type !== 'm.room.message') return true;

    // Only the owner's own Beeper messages go to Zalo, and only once. The DB check covers
    // events handled before a restart, which the in-memory set no longer holds.
    if (isOwnEcho(event, this.deps.ownerUserId, this.deps.bridgedEventIds, true)) return true;
    if (event.event_id && this.deps.store.hasEventId(event.event_id)) return true;

    const content = event.content as {
      msgtype?: string;
      body?: string;
      url?: string;
      formatted_body?: string;
      'm.mentions'?: { user_ids?: string[] };
      'm.new_content'?: { body?: string; formatted_body?: string; 'm.mentions'?: { user_ids?: string[] } };
      'm.relates_to'?: { rel_type?: string; event_id?: string; 'm.in_reply_to'?: { event_id?: string } };
    };

    // Media (encrypted rooms put the mxc under file.url; unencrypted under url)
    if (
      content.msgtype === 'm.image' ||
      content.msgtype === 'm.video' ||
      content.msgtype === 'm.file' ||
      content.msgtype === 'm.audio'
    ) {
      const mxc = content.url ?? (content as { file?: { url?: string } }).file?.url;
      if (mxc) {
        await this.handleMedia(event, portal, content.msgtype, mxc, content);
        return true;
      }
    }
    if (content.msgtype !== 'm.text' || !content.body) {
      await this.notice(event.room_id, '[bridge] this message type is not supported outbound yet');
      return true;
    }

    let body = content.body;
    let quote;

    const isEdit = content['m.relates_to']?.rel_type === 'm.replace';
    // Matrix edits: Zalo has no edit API — send the corrected text as a fresh message
    if (isEdit) {
      body = content['m.new_content']?.body ?? body.replace(/^\* /, '');
    }

    // Matrix replies: resolve the quoted Zalo message and strip the "> ..." fallback lines
    const repliedEventId = content['m.relates_to']?.['m.in_reply_to']?.event_id;
    if (repliedEventId) {
      body = stripReplyFallback(body);
      const quoteJson = this.deps.store.getQuoteJsonByEventId(repliedEventId);
      if (quoteJson) {
        try {
          quote = JSON.parse(quoteJson);
        } catch {
          quote = undefined;
        }
      }
    }

    // @mentions → Zalo mentions on the FINAL body. Beeper sends m.mentions.user_ids
    // without a formatted_body pill, so that's the primary source; pills are a fallback.
    const userIds = (isEdit ? content['m.new_content']?.['m.mentions'] : content['m.mentions'])?.user_ids ?? [];
    /** Zalo uid behind a mentioned MXID: the owner maps to our own Zalo id, ghosts to their uid, others to null. */
    const uidFromMxid = (mxid: string): string | null => {
      if (mxid === this.deps.ownerUserId) return this.deps.zalo.ownId;
      return this.deps.puppets.uidFor(mxid);
    };
    let mentions = mentionsFromUserIds(body, userIds, (mxid) => {
      const uid = uidFromMxid(mxid);
      if (!uid) return null;
      const name = mxid === this.deps.ownerUserId ? null : this.deps.store.getPuppetDisplayName(uid);
      return name ? { uid, name } : null;
    });
    if (mentions.length === 0) {
      const formattedBody = isEdit ? content['m.new_content']?.formatted_body : content.formatted_body;
      mentions = parseOutboundMentions(body, formattedBody, uidFromMxid);
    }

    // Beeper's link preview of this message, so the Zalo card shows the same title/description
    const preview = linkPreviewHint(
      (isEdit ? content['m.new_content'] : content) as Record<string, unknown> | undefined,
      body,
    );

    // Echo guards armed for this send that have not been matched yet. A failed attempt
    // must disarm exactly the guards it armed: a send can fail before onBeforeSend runs
    // (nothing to cancel — cancelling would disarm another send's guard) or after it
    // (a live guard would swallow a real phone-typed message with the same text).
    let armedGuards = 0;
    /** onBeforeSend hook: arms one text echo guard at real send time and counts it. */
    const armGuard = () => {
      this.deps.echo.expect(portal.thread_id, body);
      armedGuards++;
    };
    /** Disarms every guard this send armed (after a failed attempt). */
    const disarmGuards = () => {
      for (; armedGuards > 0; armedGuards--) this.deps.echo.cancel(portal.thread_id, body);
    };
    try {
      // expect() runs via onBeforeSend AFTER the rate-limit wait — the suppression
      // TTL must start at real send time or bursts outlive it (duplicate echoes)
      let sendResult;
      try {
        sendResult = await this.deps.zalo.sendText(
          portal.thread_id,
          portal.thread_type,
          body,
          quote,
          armGuard,
          mentions,
          preview,
        );
      } catch (quoteErr) {
        if (!quote) throw quoteErr;
        // A stale/incompatible quote payload can be rejected — degrade to a plain send
        console.warn('[outbound] quoted send failed, retrying without quote:', errorMessage(quoteErr));
        disarmGuards();
        sendResult = await this.deps.zalo.sendText(
          portal.thread_id,
          portal.thread_type,
          body,
          undefined,
          armGuard,
          mentions,
          preview,
        );
      }
      if (sendResult.msgId)
        this.deps.store.recordMessage(sendResult.msgId, event.room_id, event.event_id ?? null, 'outbound');
      else if (event.event_id) this.deps.store.markOutboundHandled(event.event_id, event.room_id);
    } catch (err) {
      disarmGuards();
      await this.notice(event.room_id, `⚠ Failed to deliver to Zalo: ${errorMessage(err)}`);
    }
    return true;
  }

  /**
   * Sends an owner's image/video/file/audio message to Zalo: downloads the media
   * from the homeserver, attaches an MSC2530 caption when present, arms the echo
   * guards, sends via zca-js and records the resulting msgIds (the first one carries
   * the Matrix event_id so a redaction can recall it). Failures post a notice.
   * @param event The Matrix media event (sender/event_id already checked by `handle`).
   * @param portal Portal the event belongs to.
   * @param msgtype Matrix msgtype of the media.
   * @param mxcUrl mxc:// URI of the (unencrypted or `file.url`) media.
   * @param content Event content (caption body, filename, mimetype info).
   */
  private async handleMedia(
    event: WeakEvent,
    portal: PortalRow,
    msgtype: string,
    mxcUrl: string,
    content: {
      body?: string;
      filename?: string;
      info?: { mimetype?: string };
      'org.matrix.msc3245.voice'?: unknown;
      file?: unknown;
    },
  ): Promise<void> {
    // Guards armed for this send — disarmed again when the send fails, so a real
    // photo / caption sent from the phone within the TTL is not swallowed as an echo
    let imageGuardArmed = false;
    let captionGuard = '';
    try {
      // Authenticated-media download via fetch (bot-sdk's downloadContent 400s on Beeper's R2 redirect)
      const downloaded = await downloadMatrixMedia(
        this.deps.homeserverUrl,
        this.deps.matrixToken,
        mxcUrl,
        this.deps.mediaMaxBytes,
      );
      let mediaBytes = downloaded.buffer;
      const downloadedMimetype = downloaded.mimetype;
      // Encrypted rooms upload ciphertext; the key and hashes travel in content.file
      if (content.file !== undefined) {
        if (!this.deps.decryptAttachment) throw new Error('encrypted attachment but encryption is disabled');
        mediaBytes = this.deps.decryptAttachment(mediaBytes, content.file);
      }
      const mimetype = content.info?.mimetype ?? downloadedMimetype;
      // A Matrix voice note (MSC3245 marker) goes out as a native Zalo voice message, which
      // Zalo clients only play as a raw ADTS AAC stream (what Zalo itself records). Anything
      // else — M4A from Beeper iOS, ogg/opus from Beeper Android — is re-encoded first. Without
      // ffmpeg, M4A still goes as a voice message (may not play) and other codecs as a file.
      const isVoiceNote = msgtype === 'm.audio' && content['org.matrix.msc3245.voice'] !== undefined;
      let voiceBytes = mediaBytes;
      let voiceFilename: `${string}.${string}` | null = null;
      if (isVoiceNote) {
        const aac = isAdts(mediaBytes) ? mediaBytes : await transcodeToAac(mediaBytes);
        if (aac) [voiceBytes, voiceFilename] = [aac, 'voice.aac'];
        else voiceFilename = aacVoiceFilename(mimetype, mediaBytes);
      }
      // MSC2530 caption: only with a `filename` field that differs from body. Without one
      // (e.g. Beeper iOS photos) body IS the filename, not a caption.
      // Attach it to the media message so Zalo shows one captioned message, not two.
      // Voice messages carry no caption (clients put "Voice message" in the body).
      const caption =
        !voiceFilename && content.filename && content.body && content.body !== content.filename ? content.body : '';
      const filename = buildFilename(msgtype, content.filename ?? content.body, mimetype);
      // Arm the pre-send guard before the network call: the selfListen echo can
      // arrive before the send resolves and we record its msgId
      this.deps.echo.expectImage(portal.thread_id);
      imageGuardArmed = true;
      if (caption) {
        this.deps.echo.expect(portal.thread_id, caption); // caption echoes as a text selfListen event
        captionGuard = caption;
      }
      let msgIds: string[];
      if (msgtype === 'm.image') {
        let width = 0;
        let height = 0;
        try {
          const dimensions = imageSize(mediaBytes);
          width = dimensions.width ?? 0;
          height = dimensions.height ?? 0;
        } catch {
          // dimensions optional
        }
        msgIds = await this.deps.zalo.sendImage(
          portal.thread_id,
          portal.thread_type,
          mediaBytes,
          filename,
          width,
          height,
          caption,
        );
      } else if (voiceFilename) {
        msgIds = await this.deps.zalo.sendVoice(portal.thread_id, portal.thread_type, voiceBytes, voiceFilename);
      } else {
        // video (.mp4) / file / non-voice audio — zca-js routes by extension
        msgIds = await this.deps.zalo.sendFile(portal.thread_id, portal.thread_type, mediaBytes, filename, caption);
      }
      // Record msgIds for echo dedup; first carries the Matrix event_id so redacting recalls it on Zalo
      msgIds.forEach((msgId, index) =>
        this.deps.store.recordMessage(msgId, portal.room_id, index === 0 ? (event.event_id ?? null) : null, 'outbound'),
      );
      if (msgIds.length === 0 && event.event_id) this.deps.store.markOutboundHandled(event.event_id, portal.room_id);
    } catch (err) {
      if (imageGuardArmed) this.deps.echo.cancelImage(portal.thread_id);
      if (captionGuard) this.deps.echo.cancel(portal.thread_id, captionGuard);
      await this.notice(portal.room_id, `⚠ Failed to send ${msgtype.replace('m.', '')} to Zalo: ${errorMessage(err)}`);
    }
  }

  /**
   * Mirrors the owner's Matrix reaction onto the bridged Zalo message and records it, so
   * removing it later (a redaction) can be mirrored too and Zalo's echo of it is
   * recognised. Ignores reactions the bridge itself posted (the owner's phone reactions),
   * reactions from others, malformed relations and unbridged targets; a failed Zalo call
   * is only logged.
   * @returns Always true (the event belonged to a portal).
   */
  private async handleReaction(event: WeakEvent, portal: PortalRow): Promise<boolean> {
    // Not claimed: the reaction row stored after the Zalo call is what stops a redelivery
    if (isOwnEcho(event, this.deps.ownerUserId, this.deps.bridgedEventIds, false)) return true;
    const content = event.content as { 'm.relates_to'?: { event_id?: string; key?: string } };
    if (event.event_id && this.deps.store.getReactionByEventId(event.event_id)) return true; // transaction retry
    const relation = content['m.relates_to'];
    if (!relation?.event_id || !relation.key) return true;
    const target = this.deps.store.getZaloTargetByEventId(relation.event_id);
    if (!target) return true;
    const icon = emojiToZalo(relation.key);
    const ownId = this.deps.zalo.ownId;
    // Recorded BEFORE the send: Zalo's echo of this reaction can beat the send's response
    if (event.event_id && ownId) {
      this.deps.store.recordReaction({
        event_id: event.event_id,
        room_id: portal.room_id,
        target_msg_id: target.zaloMsgId,
        sender_id: ownId,
        zalo_icon: icon,
      });
    }
    try {
      // Zalo accepts cliMsgId 0 when unknown (verified live against the undo/react endpoints)
      await this.deps.zalo.react(portal.thread_id, portal.thread_type, target.zaloMsgId, target.cliMsgId ?? '0', icon);
    } catch (err) {
      if (event.event_id) this.deps.store.deleteReaction(event.event_id);
      console.warn('outbound reaction failed:', errorMessage(err));
    }
    return true;
  }

  /**
   * The owner removed a reaction in Beeper → remove it on Zalo. Zalo only removes ALL of
   * the account's reactions on a message at once, so the owner's remaining reactions on
   * it are added back afterwards. The removal's own echo is guarded (EchoSuppressor).
   */
  private async removeReaction(reaction: ReactionRow, portal: PortalRow): Promise<void> {
    this.deps.store.deleteReaction(reaction.event_id);
    if (reaction.sender_id !== this.deps.zalo.ownId) return; // a contact's reaction: not ours to remove
    const targetEventId = this.deps.store.getEventIdByMsgId(reaction.target_msg_id);
    const target = targetEventId ? this.deps.store.getZaloTargetByEventId(targetEventId) : null;
    const msgId = reaction.target_msg_id;
    const cliMsgId = target?.cliMsgId ?? '0';
    this.deps.echo.expectReactionRemoval(portal.thread_id, msgId);
    try {
      await this.deps.zalo.react(portal.thread_id, portal.thread_type, msgId, cliMsgId, REACTION_NONE);
    } catch (err) {
      this.deps.echo.cancelReactionRemoval(portal.thread_id, msgId);
      await this.notice(portal.room_id, `⚠ Zalo reaction removal failed: ${errorMessage(err)}`);
      return;
    }
    for (const remaining of this.deps.store.getReactions(msgId, reaction.sender_id)) {
      await this.deps.zalo
        .react(portal.thread_id, portal.thread_type, msgId, cliMsgId, remaining.zalo_icon)
        .catch((err: unknown) => console.warn('re-adding a reaction failed:', errorMessage(err)));
    }
  }

  /**
   * Turns the owner's redaction of a bridged message into a Zalo recall. Only
   * outbound (own) messages can be recalled; otherwise, or when the recall fails,
   * a notice explains why in the room.
   * @returns Always true (the event belonged to a portal).
   */
  private async handleRedaction(event: WeakEvent, portal: PortalRow): Promise<boolean> {
    if (event.sender !== this.deps.ownerUserId) return true;
    // `redacts` is top-level up to room v10 and inside content from v11
    const redactedEventId = (event as { redacts?: string }).redacts ?? (event.content as { redacts?: string }).redacts;
    if (!redactedEventId) return true;
    // Un-reacting is a redaction of the m.reaction event
    const reaction = this.deps.store.getReactionByEventId(redactedEventId);
    if (reaction) {
      await this.removeReaction(reaction, portal);
      return true;
    }
    const target = this.deps.store.getZaloTargetByEventId(redactedEventId);
    if (!target) return true; // not a bridged message
    // Zalo can only recall the account's OWN messages (same rule as the app)
    if (target.direction !== 'outbound') {
      await this.notice(portal.room_id, '[bridge] Zalo only allows recalling your own messages');
      return true;
    }
    try {
      // cliMsgId 0 is accepted by Zalo's undo endpoint (verified live: status 0)
      await this.deps.zalo.recall(portal.thread_id, portal.thread_type, target.zaloMsgId, target.cliMsgId ?? '0');
    } catch (err) {
      await this.notice(portal.room_id, `⚠ Zalo recall failed: ${errorMessage(err)}`);
    }
    return true;
  }

  /**
   * The owner's poll activity in a portal: poll.start creates a Zalo group poll, poll.response
   * votes (an empty answer list removes the vote), poll.end locks the poll. Skips what the bridge
   * itself posted (SELF_BRIDGE_MARKER / bridgedEventIds), other senders and redelivered events.
   * Failures come back as a room notice, after the local state is put back.
   * @returns Always true (the event belonged to a portal).
   */
  private async handlePoll(event: WeakEvent, portal: PortalRow): Promise<boolean> {
    if (isOwnEcho(event, this.deps.ownerUserId, this.deps.bridgedEventIds, true)) return true;
    const content = event.content as Record<string, unknown>;
    if (event.type === POLL_RESPONSE) await this.votePoll(content, portal);
    else if (event.type === POLL_END) await this.endPoll(content, portal);
    else await this.createPoll(event, content, portal);
    return true;
  }

  /** poll.start → `createPoll`; the poll's Zalo ids are recorded so votes and the end map back. */
  private async createPoll(event: WeakEvent, content: Record<string, unknown>, portal: PortalRow): Promise<void> {
    const { store, zalo, echo } = this.deps;
    if (portal.thread_type !== 'group') {
      await this.notice(portal.room_id, '⚠ Zalo polls only work in group chats, so this poll was not sent');
      return;
    }
    const start = parsePollStart(content);
    if (!start) {
      await this.notice(portal.room_id, '⚠ This poll has no question or answers, so it was not sent to Zalo');
      return;
    }
    const multi = start.maxSelections > 1;
    // Armed BEFORE the call: Zalo's update_board echo can beat the call's response
    echo.expectPoll(portal.thread_id);
    try {
      const poll = await zalo.createPoll(portal.thread_id, {
        question: start.question,
        options: start.answers.map((answer) => answer.text),
        multiChoice: multi,
      });
      if (event.event_id) {
        store.recordPoll({
          pollId: poll.pollId,
          roomId: portal.room_id,
          eventId: event.event_id,
          creatorId: zalo.ownId,
          options: start.answers.flatMap((answer, i) => {
            const option = poll.options[i];
            return option ? [{ optionId: option.optionId, answerId: answer.id, content: answer.text }] : [];
          }),
          multi,
        });
        echo.settlePoll(portal.thread_id, poll.pollId);
      }
    } catch (err) {
      echo.cancelPoll(portal.thread_id);
      if (event.event_id) this.deps.bridgedEventIds.delete(event.event_id); // a redelivery may retry
      await this.notice(portal.room_id, `⚠ Failed to deliver the poll to Zalo: ${errorMessage(err)}`);
    }
  }

  /**
   * poll.response → `votePoll`. Matrix events are handled concurrently, so the votes of one poll
   * go out one after the other: Zalo must end up with the owner's newest choice.
   */
  private async votePoll(content: Record<string, unknown>, portal: PortalRow): Promise<void> {
    const { store } = this.deps;
    const response = parsePollResponse(content);
    const poll = response && store.getPollByEventId(response.startEventId);
    if (!response || !poll || poll.closed) return;
    const optionIds = response.answers.flatMap((id) => {
      const option = poll.options.find((o) => o.answerId === id);
      return option ? [option.optionId] : [];
    });
    const previous = this.lastVotes.get(poll.pollId) ?? Promise.resolve();
    const current: Promise<void> = previous.then(() =>
      this.deliverVote(poll.pollId, optionIds, portal.room_id, () => this.lastVotes.get(poll.pollId) !== current),
    );
    this.lastVotes.set(poll.pollId, current);
    try {
      await current;
    } finally {
      if (this.lastVotes.get(poll.pollId) === current) this.lastVotes.delete(poll.pollId);
    }
  }

  /**
   * Sends one vote. It is stored first (Zalo's echo can win the race) and restored on failure.
   * A network error is retried: a vote carries the full choice, so sending it twice is harmless.
   *
   * @param superseded - Whether the owner has voted again since; this vote is then dropped silently.
   */
  private async deliverVote(
    pollId: number,
    optionIds: number[],
    roomId: string,
    superseded: () => boolean,
  ): Promise<void> {
    const { store, zalo } = this.deps;
    if (superseded()) return;
    const ownId = zalo.ownId;
    const saveVote = (votes: number[] | undefined) => {
      if (!ownId) return;
      const next = { ...store.getPollById(pollId)!.votes };
      if (votes?.length) next[ownId] = votes;
      else delete next[ownId];
      store.setPollVotes(pollId, next);
    };
    const before = ownId ? store.getPollById(pollId)!.votes[ownId] : undefined;
    saveVote(optionIds);
    for (let attempt = 0; ; attempt++) {
      try {
        await zalo.votePoll(pollId, optionIds);
        return;
      } catch (err) {
        const reason = describeDownloadError(err);
        console.warn(`[poll] vote attempt ${attempt + 1} failed:`, reason);
        const delay = isTransientMediaError(err) ? VOTE_RETRY_DELAYS_MS[attempt] : undefined;
        if (delay !== undefined && !superseded()) await sleep(delay);
        if (delay !== undefined && !superseded()) continue;
        saveVote(before);
        if (!superseded()) await this.notice(roomId, `⚠ Failed to deliver the vote to Zalo: ${reason}`);
        return;
      }
    }
  }

  /** poll.end → `lockPoll`. Marked closed first so Zalo's echo does not post a second poll.end; reopened on failure. */
  private async endPoll(content: Record<string, unknown>, portal: PortalRow): Promise<void> {
    const startEventId = parsePollEnd(content);
    const poll = startEventId && this.deps.store.getPollByEventId(startEventId);
    if (!poll || poll.closed) return;
    this.deps.store.closePoll(poll.pollId);
    try {
      await this.deps.zalo.lockPoll(poll.pollId);
    } catch (err) {
      this.deps.store.closePoll(poll.pollId, false);
      await this.notice(portal.room_id, `⚠ Failed to end the poll on Zalo: ${errorMessage(err)}`);
    }
  }

  /**
   * Posts an `m.notice` from the bridge bot into a room (status/error feedback).
   * Best-effort: the bot isn't a member of DM portals (created by the ghost), so
   * a notice there fails to join — never let that bubble up as a handler error.
   * Failures are logged and swallowed.
   */
  private async notice(roomId: string, body: string): Promise<void> {
    await this.deps.bridge
      .getIntent()
      .sendMessage(roomId, { msgtype: 'm.notice', body })
      .catch((err: unknown) => console.warn(`notice to ${roomId} failed:`, errorMessage(err)));
  }
}
