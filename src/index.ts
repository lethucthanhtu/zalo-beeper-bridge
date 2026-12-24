// Entrypoint: load config → start Zalo client + appservice → route events.
// Top-level module (top-level await): everything below runs once at process start.
// Startup throws (missing config / as_token / user namespace, ghost namespace mismatch)
// are deliberate fail-fast exits.
import { Logger } from 'matrix-appservice-bridge';
import { loadConfig } from './config.ts';
import { EchoSuppressor } from './bridge/echo-suppressor.ts';
import { InboundHandler } from './bridge/inbound-handler.ts';
import { InboundRetryQueue } from './bridge/inbound-retry-queue.ts';
import { MediaRepairQueue } from './bridge/media-repair.ts';
import { MappingStore } from './bridge/mapping-store.ts';
import { ownerIntent } from './bridge/owner-intent.ts';
import { OutboundHandler } from './bridge/outbound-handler.ts';
import { GroupNameBackfill } from './bridge/group-name-backfill.ts';
import { PortalManager } from './bridge/portal-manager.ts';
import { CallRingHandler } from './bridge/call-ring.ts';
import { PresenceHandler } from './bridge/presence-handler.ts';
import { PuppetRegistry } from './bridge/puppet-registry.ts';
import { bridgeIdFor } from './matrix/bridge-id.ts';
import { SyncManager } from './bridge/sync-manager.ts';
import { createBridge, loadRegistration, startBridge } from './matrix/appservice.ts';
import { MatrixClient } from '@vector-im/matrix-bot-sdk';
import {
  createCryptoAppService,
  decryptAttachment,
  initBotCrypto,
  installEncryptedSend,
  installMemberInvalidation,
  prepareIncomingEvent,
  type RoomEncryption,
  type MembershipClient,
  type SendingClient,
} from './matrix/crypto.ts';
import { installOriginTimestamp, type TimestampedClient } from './matrix/origin-ts.ts';
import { AVATAR_MAX_BYTES, createZaloStatePublisher } from './matrix/beeper-bridge-state.ts';
import { fetchMediaCapped } from './bridge/media-fetch.ts';
import { handleBotEvent, type BotCommandContext } from './matrix/bot-commands.ts';
import { bridgeBranding, ensureNetworkIdentity } from './matrix/network-branding.ts';
import { ZaloClient } from './zalo/zalo-client.ts';
import { errorMessage } from './error-message.ts';

const config = loadConfig();
// matrix-appservice-bridge logs nothing until its root logger is configured
Logger.configure({ console: config.logging.level });
// Registration: as_token, ghost namespace, and the appservice id used to build the
// bridge-info state_key (<domain>/<registration id> — see network-branding.ts)
const registration = loadRegistration(config.matrix.registrationPath);
const asToken = registration.getAppServiceToken()!;

const zalo = new ZaloClient({
  credsPath: config.zalo.credsPath,
  messagesPerMinute: config.zalo.messagesPerMinute,
  burst: config.zalo.burst,
});

const store = new MappingStore(config.bridge.dbPath);

const echoSuppressor = new EchoSuppressor();

const botUserId = `@${registration.getSenderLocalpart()}:${config.matrix.domain}`;
// Set once the bot crypto device is up (encryption.enabled); unset = rooms are handled plain
let roomCrypto: RoomEncryption | undefined;

// `outbound`, `presence` and `botContext` are declared further down; these handlers only
// run once startBridge() is listening, by which time all exist.
const bridge = createBridge(
  config,
  registration,
  /**
   * Matrix timeline/state event: portal traffic goes to the outbound (Matrix → Zalo) handler,
   * everything else to the management-bot command handler.
   */
  async (rawEvent) => {
    let event = rawEvent;
    if (roomCrypto) {
      const prepared = await prepareIncomingEvent(event as unknown as Record<string, unknown>, {
        rooms: roomCrypto,
        isBridgeUser: (userId) => userId === botUserId || registration.isUserMatch(userId, false),
        onDecryptFailure: async (failed, err) => {
          console.warn(`[crypto] could not decrypt ${String(failed.event_id)} in ${String(failed.room_id)}:`, err);
          if (event.room_id && store.isPortalRoom(event.room_id))
            await bridge.getIntent().sendMessage(event.room_id, {
              msgtype: 'm.notice',
              body: '⚠️ Bridge không giải mã được tin này nên chưa gửi sang Zalo',
            });
        },
      });
      if (!prepared) return;
      event = prepared as unknown as typeof rawEvent;
    }
    // Portal rooms carry conversation traffic (outbound); everything else is bot commands
    if (event.room_id && store.isPortalRoom(event.room_id)) {
      await outbound.handle(event);
      return;
    }
    await handleBotEvent(botContext, event);
  },
  /**
   * Matrix ephemeral EDU: the owner's read receipts in a portal are mirrored onto Zalo as "seen".
   */
  async (event) => {
    // Owner receipts/typing in a portal → Zalo (Beeper's privacy settings decide whether
    // it sends them at all); presence events carry no room_id
    if (event.type === 'm.receipt' && store.isPortalRoom(event.room_id))
      await presence.handleOwnerReceipt(event.room_id, event.content as Record<string, unknown>);
    else if (event.type === 'm.typing' && store.isPortalRoom(event.room_id))
      await presence.handleOwnerTyping(event.room_id, event.content.user_ids);
  },
);

// bridge name = sender_localpart minus the trailing "bot" (sh-zalobot → sh-zalo):
// used for the remote-state endpoint, the double-puppet source tag and the ghost prefix
const bridgeAppId = bridgeIdFor(registration.getSenderLocalpart() ?? undefined);
const branding = bridgeBranding(config, {
  id: registration.getId(),
  sender_localpart: registration.getSenderLocalpart(),
});

// Shared between in/out handlers: event_ids the bridge posted as the owner (own
// phone messages) + events already sent outbound — prevents re-sending / loops.
const bridgedEventIds = new Set<string>();

const puppets = new PuppetRegistry(
  bridge,
  store,
  config.matrix.domain,
  (uid) => zalo.getUserProfile(uid),
  `${bridgeAppId}_`,
);
// roomCrypto is set further down, once the bot device is up: resolve it lazily
const portals = new PortalManager(bridge, store, puppets, config.matrix.owner, branding, () => roomCrypto);
const inbound = new InboundHandler({
  bridge,
  store,
  puppets,
  portals,
  echo: echoSuppressor,
  ownerUserId: config.matrix.owner,
  mediaMaxBytes: config.bridge.mediaMaxBytes,
  resolveGroupName: (threadId) => zalo.getGroupName(threadId),
  resolveStickerUrl: (stickerId) => zalo.getStickerImageUrl(stickerId),
  getOwnZaloId: () => zalo.ownId,
  bridgedEventIds,
  bridgeId: bridgeAppId,
  isEncrypted: async (roomId) => (await roomCrypto?.isEncrypted(roomId)) ?? false,
  getPollDetail: (pollId) => zalo.getPollDetail(pollId),
  // Zalo sends a system bubble next to a pin event, in either order: wait this long for the pair
  pinBubbleHoldMs: 1500,
  // mediaRepair and inboundRetry are declared just below; a failure can only happen once messages flow
  onMediaFailure: (msg) => mediaRepair.schedule(msg),
  onInboundFailure: (msgId, ts) => inboundRetry.schedule(msgId, ts),
});
// Messages that could not be bridged at all are stored and retried in the background
const inboundRetry = new InboundRetryQueue({
  retry: (msgId) => inbound.retryFailed(msgId),
  giveUp: (msgId) => store.deleteInboundFailure(msgId),
});
let inboundRetryResumed = false;
// Media that failed to bridge is retried in the background (stored links, then fresh ones)
const mediaRepair = new MediaRepairQueue({
  repair: (msg) => inbound.repairMedia(msg),
  refetch: (ref) => zalo.fetchMessage(ref.threadId, ref.threadType, ref.msgId),
});
// Failures from before a restart: picked up once the listener is connected (re-fetch only)
const MEDIA_REPAIR_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
let mediaRepairResumed = false;

const outbound = new OutboundHandler({
  bridge,
  store,
  puppets,
  zalo,
  echo: echoSuppressor,
  ownerUserId: config.matrix.owner,
  mediaMaxBytes: config.bridge.mediaMaxBytes,
  homeserverUrl: config.matrix.homeserverUrl,
  matrixToken: asToken,
  decryptAttachment: config.encryption.enabled ? decryptAttachment : undefined,
  bridgedEventIds,
});
const syncManager = new SyncManager({ zalo, portals, inbound, store });
const groupNameBackfill = new GroupNameBackfill({
  store,
  lookup: (groupIds) => zalo.getGroupNames(groupIds),
  rename: (threadId, name) => portals.renameGroupPortal(threadId, name),
});
const botContext: BotCommandContext = {
  bridge,
  zalo,
  ownerUserId: config.matrix.owner,
  runSync: () => syncManager.run(),
  listAccounts: () => store.listAccounts(),
  listMediaFailures: () =>
    store.listOpenMediaFailures().map((room) => {
      const portal = store.getPortalByRoom(room.roomId);
      return { ...room, name: portal?.name ?? null, threadId: portal?.thread_id ?? null };
    }),
  mediaRepairQueued: () => mediaRepair.size(),
};

// Fail fast if computed ghost MXIDs cannot be registered under this appservice
const sampleGhost = puppets.mxidFor('1234567890');
if (!registration.isUserMatch(sampleGhost, true)) {
  throw new Error(`Ghost MXID ${sampleGhost} is outside the registration's user namespace — check registration.yaml`);
}

// Beeper needs a remote-account state to show the network and its chats (see beeper-bridge-state.ts)
const publishZaloState = createZaloStatePublisher({
  homeserverUrl: config.matrix.homeserverUrl,
  bridgeId: bridgeAppId,
  asToken,
  fallbackName: config.network.name,
  getOwnId: () => zalo.ownId,
  getOwnProfile: (uid) => zalo.getUserProfile(uid),
  /** Downloads the own Zalo avatar (CDN-guarded, size-capped) and re-hosts it as mxc://. */
  uploadAvatar: async (avatarUrl) => {
    const { buffer, mimetype } = await fetchMediaCapped(avatarUrl, AVATAR_MAX_BYTES);
    return bridge.getIntent().uploadContent(buffer, { type: mimetype, name: 'zalo-avatar' });
  },
});

// Ghost name/avatar repair runs once per process: ghosts created by the history
// importer never had their Zalo profile looked up (no names, no avatars).
// Zalo rate-limits getUserInfo ("Vượt quá số request cho phép" at 50 uids / 2 s), so
// the repair is paced gently and, after a refused lookup, waits an hour before the
// next connect may retry — protecting the account matters more than finishing fast.
const PROFILE_REPAIR_PACE = { batchSize: 20, pauseMs: 15_000 };
const PROFILE_REPAIR_RETRY_AFTER_MS = 60 * 60 * 1000;
let profileRepairStarted = false;
let profileRepairFailedAt = 0;

// Zalo listener lifecycle → logs + Beeper remote-account state
zalo.on('connected', () => {
  console.log('[zalo] listener connected');
  // Multi-account groundwork: remember this account and file untagged rows under it
  const ownId = zalo.ownId;
  if (ownId) {
    // a DB error (e.g. the history importer holding the write lock) must not crash the listener
    try {
      const assigned = store.bindAccount(ownId, config.zalo.credsPath);
      if (assigned.portals || assigned.messages) {
        console.log(`[bridge] account ${ownId}: ${assigned.portals} portals, ${assigned.messages} messages assigned`);
      }
    } catch (err) {
      console.warn('[bridge] recording the Zalo account failed (retried on the next connect):', err);
    }
  }
  void portals.repairDmGhostNames().catch((err: unknown) => console.warn('DM name repair failed:', err));
  if (!inboundRetryResumed) {
    inboundRetryResumed = true;
    try {
      const failed = store.listInboundFailures();
      for (const { zaloMsgId, ts } of failed) inboundRetry.schedule(zaloMsgId, ts);
      if (failed.length)
        console.log(`[bridge] ${failed.length} messages that failed before the restart queued for retry`);
    } catch (err) {
      console.warn('[bridge] could not queue the stored failed messages:', errorMessage(err));
    }
  }
  if (!mediaRepairResumed) {
    mediaRepairResumed = true;
    try {
      const open = store.listOpenMediaFailuresSince(Date.now() - MEDIA_REPAIR_LOOKBACK_MS);
      for (const failure of open)
        mediaRepair.scheduleRefetch({
          msgId: failure.zaloMsgId,
          threadId: failure.threadId,
          threadType: failure.threadType,
        });
      if (open.length) console.log(`[media] ${open.length} recent media failures queued for repair`);
    } catch (err) {
      console.warn('[media] could not queue recent media failures:', errorMessage(err));
    }
  }
  if (!profileRepairStarted && Date.now() - profileRepairFailedAt >= PROFILE_REPAIR_RETRY_AFTER_MS) {
    profileRepairStarted = true;
    void puppets
      .repairMissingProfiles((uids) => zalo.getUserProfiles(uids), PROFILE_REPAIR_PACE)
      .then(({ named, withAvatar, checked, complete }) => {
        console.log(`[bridge] profile repair: ${checked} profiles checked, ${named} named, ${withAvatar} avatars set`);
        // a lookup failed mid-way (e.g. Zalo refused): retry on a connect after the cooldown
        if (!complete) {
          profileRepairStarted = false;
          profileRepairFailedAt = Date.now();
        }
      })
      .catch((err: unknown) => {
        profileRepairStarted = false;
        profileRepairFailedAt = Date.now();
        console.warn('profile repair failed:', err);
      });
  }
  void publishZaloState('CONNECTED');
});
zalo.on('reconnecting', (attempt, delayMs) => {
  console.warn(`[zalo] listener reconnecting (attempt ${attempt}, in ${delayMs}ms)`);
  void publishZaloState('TRANSIENT_DISCONNECT');
});
zalo.on('dead', (reason) => {
  console.error(`[zalo] listener DEAD: ${reason} — send 'login' in the management room`);
  void publishZaloState('BAD_CREDENTIALS');
});
zalo.on('loggedOut', () => void publishZaloState('LOGGED_OUT'));
// After every (re)connect: fetch what arrived while the bridge was away (sleep, restart)
zalo.on('catchUp', () => {
  syncManager
    .catchUp()
    .catch((err: unknown) => console.warn('[sync] catch-up failed:', errorMessage(err)))
    // once per process, after the first catch-up: groups renamed while the bridge was away
    // never produced an event (a reconnect in the same process does not repeat it)
    .then(() => groupNameBackfill.run())
    .catch((err: unknown) => console.warn('[sync] group names failed:', errorMessage(err)));
});
// Every Zalo message (incoming and own) → inbound handler (Zalo → Matrix)
zalo.on('message', (message) => {
  // Ids only, never content — enough to tell "Zalo sent nothing" from "bridging failed"
  console.log(
    `[zalo] ${message.isSelf ? 'own' : 'in'} ${message.threadType} ${message.content.kind} thread=${message.threadId} msg=${message.msgId}`,
  );
  inbound.handle(message);
});
// Pins / unpins (group_event + friend_event) → m.room.pinned_events state
zalo.on('pin', (pinEvent) => {
  console.log(
    `[zalo] ${pinEvent.action} ${pinEvent.threadType} thread=${pinEvent.threadId} msg=${pinEvent.msgId ?? '-'}`,
  );
  inbound.handlePin(pinEvent);
});
// Group renames (group_event update) → m.room.name, so the Beeper room follows the Zalo group name
zalo.on('group-rename', (renameEvent) => {
  console.log(`[zalo] group rename thread=${renameEvent.threadId}${renameEvent.isSelf ? ' (own)' : ''}`);
  void portals
    .renameGroupPortal(renameEvent.threadId, renameEvent.name)
    .catch((err: unknown) => console.warn('[bridge] group rename failed:', errorMessage(err)));
});
// Group polls (group_event board topics) → MSC3381 poll events
zalo.on('poll', (pollEvent) => {
  console.log(`[zalo] poll ${pollEvent.action} thread=${pollEvent.threadId} poll=${pollEvent.pollId}`);
  inbound.handlePoll(pollEvent);
});
// A ringing Zalo call → "📞 Cuộc gọi đến…" from the caller's ghost, removed when it stops ringing
const callRing = new CallRingHandler(store, puppets, () => zalo.ownId);
zalo.on('call', (signal) => void callRing.handle(signal));
const presence = new PresenceHandler(store, puppets, zalo, config.matrix.owner, () => zalo.ownId, {
  ownerIntent: () => ownerIntent(bridge, config.matrix.owner),
  bridgedEventIds,
  bridgeId: bridgeAppId,
  echo: echoSuppressor,
});
// Zalo ephemeral signals → ghost read receipts / typing / reactions in Matrix (errors logged)
zalo.on(
  'seen',
  (seenEvent) =>
    void presence.handleSeen(seenEvent).catch((err: unknown) => console.warn('seen handling failed:', err)),
);
zalo.on(
  'typing',
  (typingEvent) =>
    void presence.handleTyping(typingEvent).catch((err: unknown) => console.warn('typing handling failed:', err)),
);
zalo.on(
  'reaction',
  (reactionEvent) =>
    void presence.handleReaction(reactionEvent).catch((err: unknown) => console.warn('reaction handling failed:', err)),
);

// Appservice MUST be up before the Zalo listener: intents throw pre-initialise,
// and the old_messages replay burst arrives immediately on ws connect
// Inbound Zalo messages keep their own send time (`?ts=`), so a catch-up after a restart
// does not stamp every missed message with the time it was replayed
installOriginTimestamp(MatrixClient.prototype as unknown as TimestampedClient);
// Experimental encryption: a crypto device for the bot, fed from appservice transactions.
// A failure here leaves the bridge running unencrypted.
let cryptoAppService: ReturnType<typeof createCryptoAppService> | undefined;
if (config.encryption.enabled) {
  try {
    const botCrypto = await initBotCrypto({
      homeserverUrl: config.matrix.homeserverUrl,
      botUserId,
      asToken,
      storePath: config.encryption.storePath,
    });
    cryptoAppService = createCryptoAppService(registration.getHomeserverToken()!, (body) =>
      botCrypto.handleTransaction(body),
    );
    roomCrypto = botCrypto.rooms;
    // Ghost and bot clients share bot-sdk's MatrixClient: encrypt their sends in encrypted rooms
    installEncryptedSend(MatrixClient.prototype as unknown as SendingClient, botCrypto.rooms);
    // The member cache must not miss the bridge's own joins and invites (room keys go to members)
    installMemberInvalidation(MatrixClient.prototype as unknown as MembershipClient, botCrypto.invalidateMembers);
    // hungryserv sends no device_lists: re-query the owner's devices now and then so new
    // Beeper logins receive room keys
    const refreshOwnerDevices = () => botCrypto.refreshDevices([config.matrix.owner]);
    refreshOwnerDevices();
    setInterval(refreshOwnerDevices, 10 * 60_000).unref();
  } catch (err) {
    console.error('[crypto] encryption disabled, device setup failed:', err);
  }
}
await startBridge(bridge, config, cryptoAppService);
await ensureNetworkIdentity(bridge, branding);
// Backfill the network chip on portals created before branding existed
void portals.rebrandExistingPortals().catch((err: unknown) => console.warn('portal rebrand failed:', err));
// Repair portals: drop ones built from prefixed pinned ids, then join the owner into
// any left at "invite" (invisible in Beeper) by the old broken owner auto-join
void portals
  .removeMalformedPortals()
  .then(() => portals.joinOwnerToExistingPortals())
  // In-place E2EE upgrade of plaintext portals (history stays plaintext, new messages are encrypted)
  .then(() => (roomCrypto && config.encryption.upgradeExisting ? portals.encryptExistingPortals() : 0))
  .catch((err: unknown) => console.warn('portal repair failed:', err));

// Silent cookie re-login at startup; QR (via 'login' command) when absent/expired
if (await zalo.loginFromSavedCredentials()) {
  zalo.startListening();
  console.log(`[zalo] re-logged in from saved credentials (uid ${zalo.ownId})`);
} else {
  console.log("[zalo] no valid saved credentials — send 'login' to the bot from Beeper");
}
