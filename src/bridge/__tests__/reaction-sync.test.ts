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
    bridgeId: 'sh-zalo',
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
      'fi.mau.double_puppet_source': 'sh-zalo',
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
    expect(lines).toEqual(['[reaction] in group=1 self=0 own=0 icon=known outcome=posted via=gmsg']);
  });

  it("logs posted for the owner's own phone reaction", async () => {
    const t = setup();
    const lines = await logged(() => t.presence.handleReaction(zaloReaction({ isSelf: true, senderId: 'me' })));
    expect(lines).toEqual(['[reaction] in group=0 self=1 own=1 icon=known outcome=posted via=gmsg']);
  });

  it('marks an icon outside the palette as unknown', async () => {
    const t = setup();
    const lines = await logged(() => t.presence.handleReaction(zaloReaction({ icon: '/-new-icon' })));
    expect(lines).toEqual(['[reaction] in group=0 self=0 own=0 icon=unknown outcome=posted via=gmsg']);
  });

  it('logs no-target when the reacted-to message was never bridged', async () => {
    const t = setup();
    const lines = await logged(() => t.presence.handleReaction(zaloReaction({ targetMsgId: 'nope' })));
    expect(lines).toEqual(['[reaction] in group=0 self=0 own=0 icon=known outcome=no-target via=none']);
  });

  it('logs dup when the same icon is already shown', async () => {
    const t = setup();
    await logged(() => t.presence.handleReaction(zaloReaction({})));
    const lines = await logged(() => t.presence.handleReaction(zaloReaction({})));
    expect(lines).toEqual(['[reaction] in group=0 self=0 own=0 icon=known outcome=dup via=gmsg']);
  });

  it('logs removed for an empty icon', async () => {
    const t = setup();
    await logged(() => t.presence.handleReaction(zaloReaction({})));
    const lines = await logged(() => t.presence.handleReaction(zaloReaction({ icon: '' })));
    expect(lines).toEqual(['[reaction] in group=0 self=0 own=0 icon=remove outcome=removed via=gmsg']);
  });

  it('logs echo for the Zalo echo of a removal made in Beeper', async () => {
    const t = setup();
    t.echo.expectReactionRemoval('t1', 'm1');
    const lines = await logged(() =>
      t.presence.handleReaction(zaloReaction({ isSelf: true, senderId: 'me', icon: '' })),
    );
    expect(lines).toEqual(['[reaction] in group=0 self=1 own=1 icon=remove outcome=echo via=gmsg']);
  });

  it('logs no-uid for an own reaction while our uid is unknown', async () => {
    const t = setup(null);
    const lines = await logged(() => t.presence.handleReaction(zaloReaction({ isSelf: true, senderId: 'me' })));
    expect(lines).toEqual(['[reaction] in group=0 self=1 own=1 icon=known outcome=no-uid via=none']);
  });

  it('logs failed when Matrix refuses the reaction', async () => {
    const t = setup();
    t.ghostSend.mockRejectedValueOnce(new Error('403'));
    const lines = await logged(() => t.presence.handleReaction(zaloReaction({})));
    expect(lines).toEqual(['[reaction] in group=0 self=0 own=0 icon=known outcome=failed via=gmsg']);
  });

  it('never puts an id, name or icon code in the line', async () => {
    const t = setup();
    const lines = await logged(() =>
      t.presence.handleReaction(zaloReaction({ senderId: 'secret-uid', senderName: 'Secret Name', icon: '/-heart' })),
    );
    expect(lines.join('')).not.toMatch(/secret|t1|m1|heart/i);
  });

  it('logs self=0 own=1 when the reaction is attributed to the owner by uid only', async () => {
    const t = setup();
    const lines = await logged(() => t.presence.handleReaction(zaloReaction({ isSelf: false, senderId: 'me' })));
    expect(lines).toEqual(['[reaction] in group=0 self=0 own=1 icon=known outcome=posted via=gmsg']);
    expect(t.ownerSend).toHaveBeenCalledTimes(1);
  });
});

describe('reaction sync — target resolved by client msg id (Zalo mobile sends gMsgID 0)', () => {
  /** A group room with one bridged message: global id gm1, client id gcli1, plus an ambiguous client id. */
  function setupGroup() {
    const t = setup();
    t.store.insertPortal({ thread_type: 'group', thread_id: 'g1', room_id: '!g:x', name: null });
    t.store.recordMessage('gm1', '!g:x', '$gmsg1', 'inbound', null, 'gcli1', 'u2');
    t.store.recordMessage('gm2', '!g:x', '$gmsg2', 'inbound', null, 'dupcli', 'u2');
    t.store.recordMessage('gm3', '!g:x', '$gmsg3', 'inbound', null, 'dupcli', 'u2');
    t.store.recordMessage('gm4', '!g:x', null, 'inbound', null, 'nullcli', 'u2'); // no Matrix event yet
    return t;
  }
  const own = (over: Partial<ZaloReactionEvent>) =>
    zaloReaction({
      threadId: 'g1',
      threadType: 'group',
      isSelf: true,
      senderId: 'me',
      targetMsgId: undefined,
      ...over,
    });

  async function logged(run: () => Promise<void>): Promise<string[]> {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await run();
    const lines = log.mock.calls.map((c) => String(c[0])).filter((line) => line.startsWith('[reaction]'));
    log.mockRestore();
    return lines;
  }

  it("posts the owner's group reaction as the owner when only the client msg id is known", async () => {
    const t = setupGroup();
    const lines = await logged(() => t.presence.handleReaction(own({ targetCliMsgId: 'gcli1' })));
    expect(lines).toEqual(['[reaction] in group=1 self=1 own=1 icon=known outcome=posted via=cli']);
    expect(t.ownerSend).toHaveBeenCalledWith('!g:x', 'm.reaction', {
      'm.relates_to': { rel_type: 'm.annotation', event_id: '$gmsg1', key: '❤️' },
      [SELF_BRIDGE_MARKER]: true,
      'fi.mau.double_puppet_source': 'sh-zalo',
    });
    // recorded under the real msg id, so later lookups by it match
    expect(t.store.getReactions('gm1', 'me')).toHaveLength(1);
  });

  it('does not guess from the client msg id when the global id is a real but unknown message', async () => {
    const t = setupGroup();
    const lines = await logged(() =>
      t.presence.handleReaction(own({ targetMsgId: 'unknown', targetCliMsgId: 'gcli1' })),
    );
    expect(lines).toEqual(['[reaction] in group=1 self=1 own=1 icon=known outcome=no-target via=none']);
    expect(t.ownerSend).not.toHaveBeenCalled();
  });

  it('falls back to the client msg id when the global id row has no Matrix event yet', async () => {
    const t = setupGroup();
    const lines = await logged(() => t.presence.handleReaction(own({ targetMsgId: 'gm4', targetCliMsgId: 'gcli1' })));
    expect(lines).toEqual(['[reaction] in group=1 self=1 own=1 icon=known outcome=posted via=cli']);
  });

  it('drops a reaction whose single client msg id row has no Matrix event yet', async () => {
    const t = setupGroup();
    const lines = await logged(() => t.presence.handleReaction(own({ targetCliMsgId: 'nullcli' })));
    expect(lines).toEqual(['[reaction] in group=1 self=1 own=1 icon=known outcome=no-target via=none']);
    expect(t.ownerSend).not.toHaveBeenCalled();
  });

  it('redacts the rows recorded under the real msg id when the removal carries only the client msg id', async () => {
    const t = setupGroup();
    await t.presence.handleReaction(own({ targetMsgId: 'gm1' })); // recorded by the global-id path
    const lines = await logged(() => t.presence.handleReaction(own({ icon: '', targetCliMsgId: 'gcli1' })));
    expect(lines).toEqual(['[reaction] in group=1 self=1 own=1 icon=remove outcome=removed via=cli']);
    expect(t.ownerRedact).toHaveBeenCalledWith('!g:x', '$ownReaction', 'Reaction removed on Zalo');
    expect(t.store.getReactions('gm1', 'me')).toHaveLength(0);
  });

  it('keys the removal echo guard by the real msg id', async () => {
    const t = setupGroup();
    await t.presence.handleReaction(own({ targetMsgId: 'gm1' }));
    t.echo.expectReactionRemoval('g1', 'gm1');
    const lines = await logged(() => t.presence.handleReaction(own({ icon: '', targetCliMsgId: 'gcli1' })));
    expect(lines).toEqual(['[reaction] in group=1 self=1 own=1 icon=remove outcome=echo via=cli']);
    expect(t.ownerRedact).not.toHaveBeenCalled();
  });

  it('drops a reaction whose client msg id matches several messages', async () => {
    const t = setupGroup();
    const lines = await logged(() => t.presence.handleReaction(own({ targetCliMsgId: 'dupcli' })));
    expect(lines).toEqual(['[reaction] in group=1 self=1 own=1 icon=known outcome=no-target via=none']);
    expect(t.ownerSend).not.toHaveBeenCalled();
  });

  it('drops a reaction with no usable target at all', async () => {
    const t = setupGroup();
    const lines = await logged(() => t.presence.handleReaction(own({})));
    expect(lines).toEqual(['[reaction] in group=1 self=1 own=1 icon=known outcome=no-target via=none']);
  });

  it('keeps the global-id path first when both ids are present', async () => {
    const t = setupGroup();
    const lines = await logged(() => t.presence.handleReaction(own({ targetMsgId: 'gm1', targetCliMsgId: 'dupcli' })));
    expect(lines).toEqual(['[reaction] in group=1 self=1 own=1 icon=known outcome=posted via=gmsg']);
  });

  it('does not double-post the echo of a Beeper reaction that arrives without a global msg id', async () => {
    const t = setup();
    await t.outbound.handle(matrixReaction('$beeperReaction', '❤️'));
    const lines = await logged(() =>
      t.presence.handleReaction(
        zaloReaction({ isSelf: true, senderId: 'me', targetMsgId: undefined, targetCliMsgId: 'cli1' }),
      ),
    );
    expect(lines).toEqual(['[reaction] in group=0 self=1 own=1 icon=known outcome=dup via=cli']);
    expect(t.ownerSend).not.toHaveBeenCalled();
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
