import { afterEach, describe, expect, it, vi } from 'vitest';
import { ZaloClient } from '../zalo-client.ts';

/** A client whose zca-js api only has a stubbed getGroupInfo. */
function clientWith(getGroupInfo: ReturnType<typeof vi.fn>) {
  const client = new ZaloClient({ credsPath: 'unused-group-names-test.json', messagesPerMinute: 600, burst: 10 });
  (client as unknown as { api: unknown }).api = { getGroupInfo };
  return client;
}

describe('ZaloClient.getGroupNames', () => {
  afterEach(() => vi.restoreAllMocks());

  it('returns null without a session', async () => {
    const client = new ZaloClient({ credsPath: 'unused.json', messagesPerMinute: 600, burst: 10 });
    expect(await client.getGroupNames(['1'])).toBeNull();
  });

  it('asks getGroupInfo once for all ids and maps id to name', async () => {
    const getGroupInfo = vi.fn().mockResolvedValue({
      gridInfoMap: { '1': { name: 'One' }, '2': { name: '' }, '3': {} },
    });
    const names = await clientWith(getGroupInfo).getGroupNames(['1', '2', '3', '4']);
    expect(getGroupInfo).toHaveBeenCalledTimes(1);
    expect(getGroupInfo).toHaveBeenCalledWith(['1', '2', '3', '4']);
    expect([...names!]).toEqual([['1', 'One']]); // empty, missing and unknown ids are left out
  });

  it('returns null and does not throw when Zalo refuses', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const getGroupInfo = vi.fn().mockRejectedValue(new Error('rate limited'));
    expect(await clientWith(getGroupInfo).getGroupNames(['1'])).toBeNull();
  });
});
