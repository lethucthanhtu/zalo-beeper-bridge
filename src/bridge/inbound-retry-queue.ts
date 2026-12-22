// Retries inbound messages that could not be bridged (Matrix unreachable, room join timeout):
// Zalo delivers a message once, and the catch-up only asks for messages newer than the last
// bridged one, so without a retry a failed message is lost as soon as a later one succeeds.
import type { RetryOutcome } from './inbound-handler.ts';
import { errorMessage } from '../error-message.ts';

const MINUTE_MS = 60_000;
/** Wait before each attempt; after the last entry the message is retried at that same interval. */
const RETRY_DELAYS_MS = [10_000, MINUTE_MS, 5 * MINUTE_MS, 15 * MINUTE_MS, 60 * MINUTE_MS];
/** A message still failing this long after its first failure is given up. */
const MAX_AGE_MS = 7 * 24 * 60 * MINUTE_MS;

type InboundRetryDeps = {
  /** Bridges the stored message again (InboundHandler.retryFailed) */
  retry: (msgId: string) => Promise<RetryOutcome>;
  /** Drops the stored message for good */
  giveUp: (msgId: string) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  now?: () => number;
};

type PendingRetry = { msgId: string; firstFailedTs: number; attempts: number };

/**
 * Schedules the retries of failed inbound messages, one attempt at a time. Holds ids only;
 * the messages themselves stay in the store, which also carries them over a restart.
 */
export class InboundRetryQueue {
  private readonly deps: InboundRetryDeps;
  private readonly pending = new Map<string, PendingRetry>();
  private chain: Promise<void> = Promise.resolve();
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly now: () => number;

  constructor(deps: InboundRetryDeps) {
    this.deps = deps;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref());
    this.now = deps.now ?? Date.now;
  }

  /**
   * Queues a stored message for retry; ignored while it is already waiting.
   *
   * @param msgId - Zalo message id.
   * @param firstFailedTs - When it first failed, unix ms.
   */
  schedule(msgId: string, firstFailedTs: number): void {
    if (this.pending.has(msgId)) return;
    const entry = { msgId, firstFailedTs, attempts: 0 };
    this.pending.set(msgId, entry);
    this.arm(entry);
  }

  private arm(entry: PendingRetry): void {
    const delay = RETRY_DELAYS_MS[Math.min(entry.attempts, RETRY_DELAYS_MS.length - 1)]!;
    this.setTimer(() => {
      this.chain = this.chain.then(() => this.run(entry));
    }, delay);
  }

  private async run(entry: PendingRetry): Promise<void> {
    const { msgId } = entry;
    entry.attempts++;
    let outcome: RetryOutcome;
    try {
      outcome = await this.deps.retry(msgId);
    } catch (err) {
      // Also a synchronous throw: it would reject the chain and stop every later retry
      outcome = { status: 'failed', error: errorMessage(err) };
    }
    if (outcome.status !== 'failed') {
      this.pending.delete(msgId);
      if (outcome.status === 'posted') console.log(`[bridge] retry of ${msgId} (attempt ${entry.attempts}) posted it`);
      return;
    }
    if (this.now() - entry.firstFailedTs < MAX_AGE_MS) {
      console.warn(`[bridge] retry of ${msgId} (attempt ${entry.attempts}) failed, retrying later: ${outcome.error}`);
      this.arm(entry);
      return;
    }
    this.pending.delete(msgId);
    try {
      this.deps.giveUp(msgId);
    } catch (err) {
      console.warn(`[bridge] could not drop ${msgId}:`, errorMessage(err));
    }
    console.error(`[bridge] gave up on ${msgId} after 7 days, it is not in Beeper: ${outcome.error}`);
  }
}
