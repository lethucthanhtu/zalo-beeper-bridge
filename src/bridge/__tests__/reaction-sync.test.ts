import { describe, expect, it, vi } from 'vitest';
import { isKnownZaloIcon } from '../../zalo/reaction-map.ts';
import { EchoSuppressor } from '../echo-suppressor.ts';
import { MappingStore } from '../mapping-store.ts';
import { OutboundHandler } from '../outbound-handler.ts';
import { SELF_BRIDGE_MARKER } from '../self-bridge.ts';
import { PresenceHandler } from '../presence-handler.ts';
import type { ZaloReactionEvent } from '../../zalo/types.ts';

const OWNER = '@owner:beeper.com';

function setup(ownId: string | null = 'me') {
  const store = new MappingStore(':memory:');
  store.insertPortal({ thread_id: 't1', thread_type: 'user', room_id: '!dm:x', name: null });
  store.recordMessage('m1', '!dm:x', '$msg1', 'inbound', null, 'cli1', 't1');
  const echo = new EchoSuppressor();
  const bridgedEventIds = new Set<string>();
  const ownerSend = vi.fn().mockResolvedValue({ event_id: '$ownReaction' });
  const ownerRedact = vi.fn().mockResolvedValue('$r');
  const ownerIntent = { sendEvent: ownerSend, matrixClient: { redactEvent: ownerRedact } };
  const ghostSend = vi.fn().mockResolvedValue({ event_id: '$ghostReaction' });
  const ghostRedact = vi.fn().mockResolvedValue('$r');
  const ghostIntent = { sendEvent: ghostSend, matrixClient: { redactEvent: ghostRedact } };
  const puppets = { intentFor: vi.fn(() => ghostIntent), ensurePuppet: vi.fn(async () => ghostIntent) };
  const zalo = { ownId: 'me', react: vi.fn().mockResolvedValue(undefined) };
  const presence = new PresenceHandler(store, puppets as never, zalo as never, OWNER, () => ownId, {
    ownerIntent: () => ownerIntent as never,
    bridgedEventIds,
    echo,
  });
  const noticeSend = vi.fn().mockResolvedValue({ event_id: '$n' });
  const outbound = new OutboundHandler({
    bridge: { getIntent: () => ({ sendMessage: noticeSend }) },
    store,
    puppets,
    zalo,
    echo,
    ownerUserId: OWNER,
    mediaMaxBytes: 1,
    homeserverUrl: 'http://hs',
    matrixToken: 'tok',
    bridgedEventIds,
  } as never);
  return { store, echo, bridgedEventIds, ownerSend, ownerRedact, ghostSend, ghostRedact, zalo, presence, outbound };
}

function zaloReaction(over: Partial<ZaloReactionEvent>): ZaloReactionEvent {
  return {
    threadId: 't1',
    threadType: 'user',
    senderId: 't1',
    isSelf: false,
    targetMsgId: 'm1',
    icon: '/-heart',
    ...over,
  };
}

function matrixReaction(eventId: string, key: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'm.reaction',
    room_id: '!dm:x',
    sender: OWNER,
    event_id: eventId,
    content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$msg1', key }, ...extra },
  } as never;
}

function matrixRedaction(redacts: string) {
  return { type: 'm.room.redaction', room_id: '!dm:x', sender: OWNER, event_id: '$red', redacts, content: {} } as never;
}

describe('reaction sync — Zalo → Beeper', () => {
  it("posts the owner's own phone reaction as the owner, marked so it is not sent back", async () => {
    const t = setup();
    await t.presence.handleReaction(zaloReaction({ isSelf: true, senderId: 'me' }));
    expect(t.ownerSend).toHaveBeenCalledWith('!dm:x', 'm.reaction', {
      'm.relates_to': { rel_type: 'm.annotation', event_id: '$msg1', key: '❤️' },
      [SELF_BRIDGE_MARKER]: true,
    });
    expect(t.bridgedEventIds.has('$ownReaction')).toBe(true);
    expect(t.store.getReactions('m1', 'me')).toHaveLength(1);
    // Beeper delivers it back to the appservice → never re-sent to Zalo
    await t.outbound.handle(matrixReaction('$ownReaction', '❤️', { [SELF_BRIDGE_MARKER]: true }));
    expect(t.zalo.react).not.toHaveBeenCalled();
  });

  it("redacts a contact's reaction when they remove it on Zalo", async () => {
    const t = setup();
    await t.presence.handleReaction(zaloReaction({}));
    expect(t.ghostSend).toHaveBeenCalledTimes(1);
    await t.presence.handleReaction(zaloReaction({ icon: '' }));
    expect(t.ghostRedact).toHaveBeenCalledWith('!dm:x', '$ghostReaction', 'Reaction removed on Zalo');
    expect(t.store.getReactions('m1', 't1')).toHaveLength(0);
  });

  it("redacts the owner's reaction when removed on the phone", async () => {
    const t = setup();
    await t.presence.handleReaction(zaloReaction({ isSelf: true, senderId: 'me' }));
    await t.presence.handleReaction(zaloReaction({ isSelf: true, senderId: 'me', icon: '' }));
    expect(t.ownerRedact).toHaveBeenCalledWith('!dm:x', '$ownReaction', 'Reaction removed on Zalo');
    // the redaction echoes to the appservice: the row is gone, so nothing goes to Zalo
    await t.outbound.handle(matrixRedaction('$ownReaction'));
    expect(t.zalo.react).not.toHaveBeenCalled();
  });
});

describe('reaction diagnostic log', () => {
  /** Runs one reaction and returns every `[reaction]` line logged during it. */
  async function logged(run: () => Promise<void>): Promise<string[]> {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await run();
    const lines = log.mock.calls.map((c) => String(c[0])).filter((line) => line.startsWith('[reaction]'));
    log.mockRestore();
    warn.mockRestore();
    return lines;
  }

  it('logs posted for a contact reaction in a group', async () => {
    const t = setup();
    const lines = await logged(() => t.presence.handleReaction(zaloReaction({ threadType: 'group', senderId: 'u2' })));
    expect(lines).toEqual(['[reaction] in group=1 self=0 own=0 icon=known outcome=posted']);
  });

  it("logs posted for the owner's own phone reaction", async () => {
    const t = setup();
    const lines = await logged(() => t.presence.handleReaction(zaloReaction({ isSelf: true, senderId: 'me' })));
    expect(lines).toEqual(['[reaction] in group=0 self=1 own=1 icon=known outcome=posted']);
  });

  it('marks an icon outside the palette as unknown', async () => {
    const t = setup();
    const lines = await logged(() => t.presence.handleReaction(zaloReaction({ icon: '/-new-icon' })));
    expect(lines).toEqual(['[reaction] in group=0 self=0 own=0 icon=unknown outcome=posted']);
  });

  it('logs no-target when the reacted-to message was never bridged', async () => {
    const t = setup();
    const lines = await logged(() => t.presence.handleReaction(zaloReaction({ targetMsgId: 'nope' })));
    expect(lines).toEqual(['[reaction] in group=0 self=0 own=0 icon=known outcome=no-target']);
  });

  it('logs dup when the same icon is already shown', async () => {
    const t = setup();
    await logged(() => t.presence.handleReaction(zaloReaction({})));
    const lines = await logged(() => t.presence.handleReaction(zaloReaction({})));
    expect(lines).toEqual(['[reaction] in group=0 self=0 own=0 icon=known outcome=dup']);
  });

  it('logs removed for an empty icon', async () => {
    const t = setup();
    await logged(() => t.presence.handleReaction(zaloReaction({})));
    const lines = await logged(() => t.presence.handleReaction(zaloReaction({ icon: '' })));
    expect(lines).toEqual(['[reaction] in group=0 self=0 own=0 icon=remove outcome=removed']);
  });

  it('logs echo for the Zalo echo of a removal made in Beeper', async () => {
    const t = setup();
    t.echo.expectReactionRemoval('t1', 'm1');
    const lines = await logged(() =>
      t.presence.handleReaction(zaloReaction({ isSelf: true, senderId: 'me', icon: '' })),
    );
    expect(lines).toEqual(['[reaction] in group=0 self=1 own=1 icon=remove outcome=echo']);
  });

  it('logs no-uid for an own reaction while our uid is unknown', async () => {
    const t = setup(null);
    const lines = await logged(() => t.presence.handleReaction(zaloReaction({ isSelf: true, senderId: 'me' })));
    expect(lines).toEqual(['[reaction] in group=0 self=1 own=1 icon=known outcome=no-uid']);
  });

  it('logs failed when Matrix refuses the reaction', async () => {
    const t = setup();
    t.ghostSend.mockRejectedValueOnce(new Error('403'));
    const lines = await logged(() => t.presence.handleReaction(zaloReaction({})));
    expect(lines).toEqual(['[reaction] in group=0 self=0 own=0 icon=known outcome=failed']);
  });

  it('never puts an id, name or icon code in the line', async () => {
    const t = setup();
    const lines = await logged(() =>
      t.presence.handleReaction(zaloReaction({ senderId: 'secret-uid', senderName: 'Secret Name', icon: '/-heart' })),
    );
    expect(lines.join('')).not.toMatch(/secret|t1|m1|heart/i);
  });
});

describe('isKnownZaloIcon', () => {
  it('is true for palette codes only', () => {
    expect(isKnownZaloIcon('/-heart')).toBe(true);
    expect(isKnownZaloIcon('/-new-icon')).toBe(false);
    expect(isKnownZaloIcon('')).toBe(false);
  });
});

describe('reaction sync — Beeper → Zalo', () => {
  it('sends the reaction and ignores its Zalo echo', async () => {
    const t = setup();
    await t.outbound.handle(matrixReaction('$beeperReaction', '❤️'));
    expect(t.zalo.react).toHaveBeenCalledWith('t1', 'user', 'm1', 'cli1', '/-heart');
    await t.presence.handleReaction(zaloReaction({ isSelf: true, senderId: 'me' }));
    expect(t.ownerSend).not.toHaveBeenCalled();
  });

  it('removes the reaction on Zalo and keeps the remaining ones', async () => {
    const t = setup();
    await t.outbound.handle(matrixReaction('$heart', '❤️'));
    await t.outbound.handle(matrixReaction('$like', '👍'));
    t.zalo.react.mockClear();
    await t.outbound.handle(matrixRedaction('$heart'));
    expect(t.zalo.react.mock.calls.map((call) => call[4])).toEqual(['', '/-strong']);
    expect(t.store.getReactionByEventId('$heart')).toBeNull();
    // Zalo's echo of the removal must not redact the remaining Beeper reaction
    await t.presence.handleReaction(zaloReaction({ isSelf: true, senderId: 'me', icon: '' }));
    expect(t.ownerRedact).not.toHaveBeenCalled();
    expect(t.store.getReactionByEventId('$like')).not.toBeNull();
  });

  it('forgets the reaction when Zalo rejects it', async () => {
    const t = setup();
    t.zalo.react.mockRejectedValueOnce(new Error('boom'));
    await t.outbound.handle(matrixReaction('$heart', '❤️'));
    expect(t.store.getReactionByEventId('$heart')).toBeNull();
  });
});

describe('linkPreviewHint', () => {
  it("reads Beeper's preview of the link in the body", async () => {
    const { linkPreviewHint } = await import('../outbound-handler.ts');
    const content = {
      'com.beeper.linkpreviews': [
        { matched_url: 'https://other.vn', 'og:title': 'Other' },
        { matched_url: 'https://a.vn/x', 'og:title': ' Title ', 'og:description': '', 'og:image': 'mxc://x/y' },
      ],
    };
    expect(linkPreviewHint(content, 'xem https://a.vn/x')).toEqual({
      url: 'https://a.vn/x',
      title: 'Title',
      description: undefined,
    });
    expect(linkPreviewHint({ 'com.beeper.linkpreviews': [] }, 'https://a.vn')).toBeNull();
    expect(linkPreviewHint({}, 'https://a.vn')).toBeUndefined();
  });
});
