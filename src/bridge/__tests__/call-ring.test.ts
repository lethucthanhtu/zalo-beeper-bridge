import { describe, expect, it, vi } from 'vitest';
import { CallRingHandler, ringBody } from '../call-ring.ts';
import { MappingStore } from '../mapping-store.ts';
import type { ZaloCallSignal } from '../../zalo/types.ts';

function setup() {
  const store = new MappingStore(':memory:');
  store.insertPortal({ thread_id: 'caller', thread_type: 'user', room_id: '!dm:x', name: null });
  store.insertPortal({ thread_id: 'grp', thread_type: 'group', room_id: '!grp:x', name: null });
  const sendEvent = vi.fn().mockResolvedValue({ event_id: '$ring' });
  const redactEvent = vi.fn().mockResolvedValue('$r');
  const intent = { sendEvent, matrixClient: { redactEvent } };
  const puppets = { ensurePuppet: vi.fn(async () => intent), intentFor: vi.fn(() => intent) };
  const handler = new CallRingHandler(store, puppets as never, () => 'me');
  return { handler, sendEvent, redactEvent, puppets };
}

const signal = (act: string, extra: Partial<ZaloCallSignal> = {}): ZaloCallSignal => ({
  act,
  callId: 'c1',
  callerId: 'caller',
  video: false,
  ...extra,
});

describe('CallRingHandler', () => {
  it('posts the ringing notice as the caller ghost in the DM portal', async () => {
    const { handler, sendEvent, puppets } = setup();
    await handler.handle(signal('request', { callerName: 'Alice' }));
    expect(puppets.ensurePuppet).toHaveBeenCalledWith('caller', 'Alice');
    expect(sendEvent).toHaveBeenCalledWith('!dm:x', 'm.room.message', { msgtype: 'm.text', body: '📞 Cuộc gọi đến…' });
  });

  it('says video for a video call', async () => {
    const { handler, sendEvent } = setup();
    await handler.handle(signal('request', { video: true }));
    expect(sendEvent.mock.calls[0]![2]).toMatchObject({ body: ringBody(true) });
    expect(ringBody(true)).toBe('📹 Cuộc gọi video đến…');
  });

  it('posts once per call id and redacts once the call stops ringing', async () => {
    const { handler, sendEvent, redactEvent } = setup();
    await handler.handle(signal('request'));
    await handler.handle(signal('request'));
    expect(sendEvent).toHaveBeenCalledTimes(1);
    await handler.handle(signal('cancel'));
    await handler.handle(signal('end_call'));
    expect(redactEvent).toHaveBeenCalledTimes(1);
    expect(redactEvent).toHaveBeenCalledWith('!dm:x', '$ring', expect.any(String));
  });

  it('redacts even when the end signal arrives while the notice is being sent', async () => {
    const { handler, sendEvent, redactEvent } = setup();
    let release!: (value: { event_id: string }) => void;
    sendEvent.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const ringing = handler.handle(signal('request'));
    await Promise.resolve();
    const ended = handler.handle(signal('answer'));
    release({ event_id: '$late' });
    await Promise.all([ringing, ended]);
    expect(redactEvent).toHaveBeenCalledWith('!dm:x', '$late', expect.any(String));
  });

  it('skips own calls, unknown callers, group threads and stray end signals', async () => {
    const { handler, sendEvent, redactEvent } = setup();
    await handler.handle(signal('request', { callerId: 'me' }));
    await handler.handle(signal('request', { callerId: 'stranger', callId: 'c2' }));
    await handler.handle(signal('request', { callerId: 'grp', callId: 'c3' }));
    await handler.handle(signal('cancel', { callId: 'c9' }));
    expect(sendEvent).not.toHaveBeenCalled();
    expect(redactEvent).not.toHaveBeenCalled();
  });

  it('logs and swallows a failed send', async () => {
    const { handler, sendEvent, redactEvent } = setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    sendEvent.mockRejectedValueOnce(new Error('M_FORBIDDEN'));
    await handler.handle(signal('request'));
    await handler.handle(signal('cancel'));
    expect(redactEvent).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
