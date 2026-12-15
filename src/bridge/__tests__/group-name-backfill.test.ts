// Start-up backfill of stale group room names: batching, pacing, once per process.
// Real SQLite store; the Zalo lookup, the rename and the pause are stubs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GroupNameBackfill } from '../group-name-backfill.ts';
import { MappingStore } from '../mapping-store.ts';

let tempDir: string;
let store: MappingStore;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'group-backfill-test-'));
  store = new MappingStore(path.join(tempDir, 'test.db'));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

/** Inserts `count` group portals g1..gN named "Old gN". */
function seedGroups(count: number): string[] {
  const ids: string[] = [];
  for (let i = 1; i <= count; i++) {
    ids.push(`g${i}`);
    store.insertPortal({ thread_id: `g${i}`, thread_type: 'group', room_id: `!g${i}:x`, name: `Old g${i}` });
  }
  return ids;
}

/** A lookup that answers every asked id with "New <id>", recording each batch. */
const lookupAll = () =>
  vi.fn(async (ids: string[]) => new Map<string, string>(ids.map((id) => [id, `New ${id}`] as const)));

describe('GroupNameBackfill', () => {
  it('asks Zalo in batches of at most 20 (45 groups = 3 calls of 20/20/5)', async () => {
    seedGroups(45);
    const lookup = lookupAll();
    const backfill = new GroupNameBackfill({
      store,
      lookup,
      rename: vi.fn(async () => undefined),
      sleep: async () => {},
    });
    await backfill.run();
    expect(lookup.mock.calls.map(([ids]) => ids.length)).toEqual([20, 20, 5]);
    expect(new Set(lookup.mock.calls.flatMap(([ids]) => ids)).size).toBe(45);
  });

  it('51 groups cost exactly 3 Zalo calls', async () => {
    seedGroups(51);
    const lookup = lookupAll();
    await new GroupNameBackfill({
      store,
      lookup,
      rename: vi.fn(async () => undefined),
      sleep: async () => {},
    }).run();
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it('ignores DM portals', async () => {
    seedGroups(2);
    store.insertPortal({ thread_id: 'u1', thread_type: 'user', room_id: '!dm:x', name: 'Alice' });
    const lookup = lookupAll();
    await new GroupNameBackfill({ store, lookup, rename: vi.fn(async () => undefined), sleep: async () => {} }).run();
    expect(lookup.mock.calls.flatMap(([ids]) => ids).sort()).toEqual(['g1', 'g2']);
  });

  it('pauses 3 s between batches, never before the first or after the last, and never in parallel', async () => {
    seedGroups(45);
    const events: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const lookup = vi.fn(async (ids: string[]) => {
      events.push(`lookup${ids.length}`);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight--;
      return new Map<string, string>();
    });
    const sleep = vi.fn(async (ms: number) => void events.push(`sleep${ms}`));
    await new GroupNameBackfill({ store, lookup, rename: vi.fn(async () => undefined), sleep }).run();
    expect(events).toEqual(['lookup20', 'sleep3000', 'lookup20', 'sleep3000', 'lookup5']);
    expect(maxInFlight).toBe(1);
  });

  it('renames only groups whose Zalo name differs from the stored one', async () => {
    seedGroups(3);
    const lookup = vi.fn(
      async () =>
        new Map([
          ['g1', 'Old g1'], // unchanged
          ['g2', 'Renamed g2'],
          ['g3', ''], // empty name: ignored
        ]),
    );
    const rename = vi.fn(async () => undefined);
    const summary = await new GroupNameBackfill({ store, lookup, rename, sleep: async () => {} }).run();
    expect(rename.mock.calls).toEqual([['g2', 'Renamed g2']]);
    expect(summary).toEqual({ checked: 3, renamed: 1, failed: 0 });
  });

  it('skips a failed batch (null) and carries on with the next ones', async () => {
    seedGroups(45);
    const lookup = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockImplementation(async (ids: string[]) => new Map(ids.map((id) => [id, `New ${id}`])));
    const rename = vi.fn(async () => undefined);
    const summary = await new GroupNameBackfill({ store, lookup, rename, sleep: async () => {} }).run();
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(rename).toHaveBeenCalledTimes(25); // 20 + 5 from the batches that answered
    expect(summary).toEqual({ checked: 45, renamed: 25, failed: 20 });
  });

  it('survives a lookup that throws and a rename that throws, counting both as failed', async () => {
    seedGroups(25);
    const lookup = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockImplementation(async (ids: string[]) => new Map(ids.map((id) => [id, `New ${id}`])));
    const rename = vi.fn(async (id: string) => {
      if (id === 'g21') throw new Error('M_FORBIDDEN');
    });
    const summary = await new GroupNameBackfill({ store, lookup, rename, sleep: async () => {} }).run();
    expect(summary).toEqual({ checked: 25, renamed: 4, failed: 21 });
  });

  it('runs once per process: a second run does nothing', async () => {
    seedGroups(3);
    const lookup = lookupAll();
    const backfill = new GroupNameBackfill({
      store,
      lookup,
      rename: vi.fn(async () => undefined),
      sleep: async () => {},
    });
    expect(await backfill.run()).toEqual({ checked: 3, renamed: 3, failed: 0 });
    expect(await backfill.run()).toBeNull();
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('a second run while the first is still going does nothing either', async () => {
    seedGroups(3);
    const lookup = lookupAll();
    const backfill = new GroupNameBackfill({
      store,
      lookup,
      rename: vi.fn(async () => undefined),
      sleep: async () => {},
    });
    const [first, second] = await Promise.all([backfill.run(), backfill.run()]);
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('with no group portals makes no Zalo call', async () => {
    const lookup = lookupAll();
    const summary = await new GroupNameBackfill({
      store,
      lookup,
      rename: vi.fn(async () => undefined),
      sleep: async () => {},
    }).run();
    expect(lookup).not.toHaveBeenCalled();
    expect(summary).toEqual({ checked: 0, renamed: 0, failed: 0 });
  });

  it('logs one summary line with counts only, never a group name', async () => {
    seedGroups(2);
    await new GroupNameBackfill({
      store,
      lookup: lookupAll(),
      rename: vi.fn(async () => undefined),
      sleep: async () => {},
    }).run();
    const log = vi.mocked(console.log).mock.calls.map((call) => call.join(' '));
    expect(log).toEqual(['[sync] group names: checked=2 renamed=2 failed=0']);
  });
});
