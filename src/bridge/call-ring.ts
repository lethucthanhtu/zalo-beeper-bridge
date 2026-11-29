// Incoming-call notice: Zalo pushes a `voip request` control while the phone rings. The
// caller's ghost posts "📞 Cuộc gọi đến…" in the DM portal so Beeper raises a notification
// (Beeper has no ring UI for bridges, like mautrix-whatsapp's CallOffer notice). The
// notice is redacted when the call is answered, cancelled or ended: the call-log bubble
// that follows ("📞 Cuộc gọi đến · 0:26" / "Cuộc gọi nhỡ") is the lasting record.
import type { MappingStore } from './mapping-store.ts';
import type { PuppetRegistry } from './puppet-registry.ts';
import type { ZaloCallSignal } from '../zalo/types.ts';
import { errorMessage } from '../error-message.ts';

/** A ring nobody ends (lost end signal) is forgotten after this long, without redacting. */
const RING_FORGET_MS = 3 * 60_000;

type Ring = { roomId: string; eventId: string; callerId: string };

/** Body of the ringing notice. */
export const ringBody = (video: boolean): string => (video ? '📹 Cuộc gọi video đến…' : '📞 Cuộc gọi đến…');

/** Posts a notice while a Zalo call rings and removes it once the call stops ringing. */
export class CallRingHandler {
  /** callId → the posted notice (a promise: the end signal can arrive while it is being sent) */
  private readonly rings = new Map<string, Promise<Ring | null>>();

  private readonly store: MappingStore;
  private readonly puppets: PuppetRegistry;
  private readonly getOwnZaloId: () => string | null;
  private readonly forgetAfterMs: number;

  constructor(
    store: MappingStore,
    puppets: PuppetRegistry,
    getOwnZaloId: () => string | null,
    forgetAfterMs = RING_FORGET_MS,
  ) {
    this.store = store;
    this.puppets = puppets;
    this.getOwnZaloId = getOwnZaloId;
    this.forgetAfterMs = forgetAfterMs;
  }

  /**
   * `request` posts the notice (once per call id); every other act (answer, cancel,
   * end_call …) redacts it. Calls placed by the owner, and callers without a DM portal
   * (first contact, group calls), are skipped. Errors are logged, never thrown.
   */
  async handle(signal: ZaloCallSignal): Promise<void> {
    if (signal.act === 'request') {
      if (this.rings.has(signal.callId) || signal.callerId === this.getOwnZaloId()) return;
      const portal = this.store.getPortalByThread(signal.callerId);
      if (!portal || portal.thread_type !== 'user') return;
      const ring = this.post(signal, portal.room_id);
      this.rings.set(signal.callId, ring);
      setTimeout(() => this.rings.delete(signal.callId), this.forgetAfterMs).unref?.();
      await ring;
      return;
    }
    const ring = this.rings.get(signal.callId);
    if (!ring) return;
    this.rings.delete(signal.callId);
    const posted = await ring;
    if (!posted) return;
    await this.puppets
      .intentFor(posted.callerId)
      .matrixClient.redactEvent(posted.roomId, posted.eventId, 'Call no longer ringing')
      .catch((err: unknown) => console.warn(`[call] ring redact ${posted.eventId} failed:`, errorMessage(err)));
  }

  /** Sends the notice as the caller's ghost; null when sending failed. */
  private async post(signal: ZaloCallSignal, roomId: string): Promise<Ring | null> {
    try {
      const intent = await this.puppets.ensurePuppet(signal.callerId, signal.callerName);
      const { event_id: eventId } = await intent.sendEvent(roomId, 'm.room.message', {
        msgtype: 'm.text',
        body: ringBody(signal.video),
      });
      console.log(`[call] ringing thread=${signal.callerId} call=${signal.callId} video=${signal.video}`);
      return { roomId, eventId, callerId: signal.callerId };
    } catch (err) {
      console.warn(`[call] ring notice for call=${signal.callId} failed:`, errorMessage(err));
      return null;
    }
  }
}
