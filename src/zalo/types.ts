// Normalized Zalo event model — the only shapes the bridge layer sees.
// Derived from live fixtures captured in Phase 1 (plans/.../reports/phase-01-spike-findings.md).
import type { LinkPreview, MediaDescriptor } from '../media-descriptor.ts';
import type { BeeperActionMessage } from './call-message.ts';

export type ZaloThreadType = 'user' | 'group';

export type ZaloContent =
  | { kind: 'text'; text: string; linkPreview?: LinkPreview }
  /** system-style line posted as m.notice (e.g. a call log bubble) */
  | { kind: 'notice'; text: string }
  /** call log bubble: posted as m.text + com.beeper.action_message (Beeper call tile) */
  | { kind: 'call'; text: string; action: BeeperActionMessage }
  /** `fallbackUrls`: other copies of the photo (HD, thumbnail), tried when `url` fails */
  | {
      kind: 'photo';
      url: string;
      thumbUrl?: string;
      fallbackUrls?: string[];
      width?: number;
      height?: number;
      caption?: string;
    }
  /** shared location → m.location; `text` is the fallback body (label, address, maps link) */
  | { kind: 'location'; latitude: number; longitude: number; label: string; text: string }
  | { kind: 'sticker'; id: number; catId: number }
  /** video / file / voice / GIF / doodle — rendered by bridge/media-content.ts */
  | { kind: 'media'; media: MediaDescriptor }
  /** the account deleted these messages "for me" on another device (chat.delete) */
  | { kind: 'delete'; msgIds: string[] }
  /** the sender recalled (undo) these messages for everyone; content.deleteMsg is set */
  | { kind: 'recall'; msgIds: string[] }
  | { kind: 'unsupported'; msgType: string };

export type ZaloMessage = {
  msgId: string;
  threadId: string;
  threadType: ZaloThreadType;
  /** uidFrom — universal puppet key (equals the sender's DM threadId) */
  senderId: string;
  senderName?: string;
  /** epoch millis */
  timestamp: number;
  /** true when sent by the bridged account itself (any device) — zca-js selfListen */
  isSelf: boolean;
  content: ZaloContent;
  /** client message id — needed by Zalo reaction/undo APIs */
  cliMsgId?: string;
  /** raw Zalo msgType (e.g. webchat, chat.photo) — needed to build seen events */
  rawMsgType?: string;
  /** Raw fields needed to quote this message later (Matrix reply → Zalo quote) */
  quotable?: ZaloQuotePayload;
  /** msgId of the message this one replies to (Zalo quote → Matrix reply) */
  replyToMsgId?: string;
  /** quoted message's client id + sender — fallback when its global msgId is unknown */
  replyToCliMsgId?: string;
  replyToSenderId?: string;
  /** @mentions in a group message (uid + position/length in the text) */
  mentions?: ZaloMention[];
};

export type ZaloMention = {
  uid: string;
  pos: number;
  len: number;
};

/** A contact's display name and avatar URL (Zalo CDN), as far as Zalo returns them. */
export type ZaloProfile = { displayName?: string; avatarUrl?: string };

/** A contact reacted to a message. */
export type ZaloReactionEvent = {
  threadId: string;
  threadType: ZaloThreadType;
  senderId: string;
  senderName?: string;
  /** true when the reaction is the account's own (echoed back by selfListen) */
  isSelf: boolean;
  /** global id of the message being reacted to; absent when Zalo sends none (the phone app sends "0") */
  targetMsgId?: string;
  /** client id of the same message; the fallback key when `targetMsgId` is absent. At least one is set. */
  targetCliMsgId?: string;
  /** Zalo reaction icon code ("/-heart", ":>", ... ; "" = removed) */
  icon: string;
};

/** Subset of TMessage that zca-js sendMessage accepts as `quote`. */
export type ZaloQuotePayload = {
  content: unknown; // string for text, object for media
  msgType: string;
  propertyExt: unknown;
  uidFrom: string;
  msgId: string;
  cliMsgId: string;
  ts: string;
  ttl: number;
};

/** A message was pinned or unpinned (group_event topics, DM friend_event pins). */
export type ZaloPinEvent = {
  threadId: string;
  threadType: ZaloThreadType;
  action: 'pin' | 'unpin';
  /** who pinned / unpinned (uid); the account's own uid when isSelf */
  actorId?: string;
  /** true when the bridged account itself pinned / unpinned */
  isSelf: boolean;
  /** global msgId of the pinned message (absent on a DM unpin, which only carries the topic id) */
  msgId?: string;
  /** Zalo's pin (topic) id */
  topicId?: string;
};

/** A group was renamed (group_event `update` / `update_setting` carrying the new name). */
export type ZaloGroupRenameEvent = {
  threadId: string;
  /** the group's new name, trimmed */
  name: string;
  /** true when the bridged account itself renamed the group */
  isSelf: boolean;
};

/** A group poll was created, voted on, locked (update) or deleted (remove) — group_event board topics. */
export type ZaloPollEvent = {
  threadId: string;
  action: 'update' | 'remove';
  /** who acted (uid, from sourceId); the account's own uid when isSelf */
  actorId?: string;
  /** who created the poll */
  creatorId?: string;
  /** true when the bridged account itself acted */
  isSelf: boolean;
  pollId: number;
  title?: string;
};

type ZaloPollOption = {
  optionId: number;
  content: string;
  votes: number;
  /** uids that picked this option; empty for an anonymous poll */
  voters: string[];
};

/** Normalized getPollDetail / createPoll result. */
export type ZaloPoll = {
  pollId: number;
  question: string;
  creatorId?: string;
  options: ZaloPollOption[];
  closed: boolean;
  multiChoice: boolean;
  anonymous: boolean;
};

/** Poll settings the account can choose when creating a poll. */
export type ZaloPollCreate = {
  question: string;
  options: string[];
  multiChoice: boolean;
};

/** Read-receipt event: someone saw messages in a thread. */
export type ZaloSeenEvent = {
  threadId: string;
  threadType: ZaloThreadType;
  msgId: string;
  /** group only: uids that saw the message; empty for DMs (the peer saw it) */
  seenUids: string[];
};

/** Typing indicator from a contact. */
export type ZaloTypingEvent = {
  threadId: string;
  threadType: ZaloThreadType;
  uid: string;
};

/** Raw zca-js listener "message" event shape (subset we rely on). */
export type RawZaloMessage = {
  type: number; // 0=User, 1=Group (zca-js ThreadType)
  threadId: string;
  isSelf: boolean;
  data: {
    msgId: string;
    msgType: string;
    uidFrom: string;
    dName?: string;
    ts: string | number;
    content: unknown;
    cliMsgId?: string;
    propertyExt?: unknown;
    ttl?: number;
    quote?: { globalMsgId?: string | number; cliMsgId?: string | number; ownerId?: string | number };
    mentions?: Array<{ uid: string; pos: number; len: number }>;
    /** present on end-to-end-encrypted 1-1 pushes (ws cmd 551): content is Signal ciphertext */
    e2ee?: unknown;
  };
};

/**
 * A Zalo call signalling push (cmd-601 control `act_type=voip`). `request` arrives while the
 * callee's phone rings; `answer`, `cancel`, `end_call` … follow, then the call-log bubble.
 */
export type ZaloCallSignal = {
  /** voip act: request, answer, answer_ack, cancel, end_call, … */
  act: string;
  callId: string;
  /** caller uid (`uidFrom`) */
  callerId: string;
  /** caller display name (request only) */
  callerName?: string;
  /** true for a video call (request only; extendData.callType 1) */
  video: boolean;
};
