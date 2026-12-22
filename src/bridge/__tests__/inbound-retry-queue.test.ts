import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RetryOutcome } from '../inbound-handler.ts';
import { InboundRetryQueue } from '../inbound-retry-queue.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

function setup(outcomes: RetryOutcome[]) {
  let now = 0;
  const timers: { fn: () => void; ms: number }[] = [];
  const retry = vi.fn(async (_msgId: string): Promise<RetryOutcome> => outcomes.shift() ?? { status: 'closed' });
  const giveUp = vi.fn();
  const queue = new InboundRetryQueue({
    retry,
    giveUp,
    setTimer: (fn, ms) => void timers.push({ fn, ms }),
    now: () => now,
  });
  const fire = async () => {
    for (const timer of timers.splice(0)) {
      now += timer.ms;
      timer.fn();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { queue, retry, giveUp, timers, fire, setNow: (ms: number) => (now = ms) };
}

const failed: RetryOutcome = { status: 'failed', error: 'ETIMEDOUT' };

describe('InboundRetryQueue', () => {
  afterEach(() => vi.restoreAllMocks());

  it('retries until the message is posted, with growing delays', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { queue, retry, timers, fire } = setup([failed, failed, { status: 'posted' }]);
    queue.schedule('m1', 0);
    const delays: number[] = [];
    while (timers.length > 0) {
      delays.push(timers[0]!.ms);
      await fire();
    }
    expect(delays).toEqual([10_000, 60_000, 300_000]);
    expect(retry).toHaveBeenCalledTimes(3);
  });

  it('ignores a message that is already waiting, and accepts it again once done', async () => {
    const { queue, timers, fire } = setup([{ status: 'posted' }]);
    queue.schedule('m1', 0);
    queue.schedule('m1', 0);
    expect(timers).toHaveLength(1);
    await fire();
    queue.schedule('m1', 0);
    expect(timers).toHaveLength(1);
  });

  it('gives up once the message has been failing for 7 days', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { queue, giveUp, timers, fire, setNow } = setup([failed]);
    setNow(7 * DAY_MS);
    queue.schedule('m1', 0);
    await fire();
    expect(giveUp).toHaveBeenCalledWith('m1');
    expect(timers).toHaveLength(0);
    expect(error).toHaveBeenCalledOnce();
  });

  it('keeps going when a retry throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { queue, retry, timers, fire } = setup([]);
    retry.mockRejectedValueOnce(new Error('db locked'));
    queue.schedule('m1', 0);
    await fire();
    expect(timers).toHaveLength(1);
  });

  it('keeps retrying the other messages when a retry throws before returning a promise', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { queue, retry, timers, fire } = setup([]);
    retry.mockImplementationOnce(() => {
      throw new Error('unreadable row');
    });
    queue.schedule('bad', 0);
    queue.schedule('good', 0);
    await fire();
    expect(retry.mock.calls).toEqual([['bad'], ['good']]);
    expect(timers).toHaveLength(1); // only the bad one waits again
  });

  it('runs one retry at a time', async () => {
    const { queue, retry, fire } = setup([]);
    let release: (outcome: RetryOutcome) => void = () => {};
    retry.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    queue.schedule('m1', 0);
    queue.schedule('m2', 0);
    await fire();
    expect(retry).toHaveBeenCalledTimes(1);
    release({ status: 'posted' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(retry).toHaveBeenCalledTimes(2);
  });
});
