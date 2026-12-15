// Start-up backfill of group room names. A rename done on Zalo while the bridge was off (or
// before live rename sync existed) never produces an event, so the room keeps its old name.
// Once per process the bridge asks Zalo for the current names, in a few paced batches (one
// getGroupInfo call per batch, never one per group: bursts on the user's MAIN Zalo account are
// a ban-risk surface), and renames the rooms whose name differs.
import type { MappingStore } from './mapping-store.ts';
import { errorMessage } from '../error-message.ts';
import { sleep as realSleep } from '../util.ts';

/** Group ids per Zalo lookup. */
const BATCH_SIZE = 20;
/** Pause between two Zalo lookups. */
const BATCH_PAUSE_MS = 3_000;

/** Collaborators of {@link GroupNameBackfill}. */
export type GroupNameBackfillDeps = {
  store: Pick<MappingStore, 'getAllPortals'>;
  /** Current names for the asked group ids (ids without a name are absent); null when the lookup failed. */
  lookup: (groupIds: string[]) => Promise<Map<string, string> | null>;
  /** Renames the room of one group (PortalManager.renameGroupPortal). */
  rename: (threadId: string, name: string) => Promise<void>;
  /** Pause between batches; injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
};

/** Counts of one backfill; `failed` = groups in a failed lookup plus failed renames. */
export type GroupNameBackfillSummary = { checked: number; renamed: number; failed: number };

/** Corrects stale group room names, at most once per process. */
export class GroupNameBackfill {
  private readonly deps: GroupNameBackfillDeps;
  private started = false;

  /** @param deps - Store, Zalo lookup, rename and pause. */
  constructor(deps: GroupNameBackfillDeps) {
    this.deps = deps;
  }

  /**
   * Looks up every group portal's name, sequentially in batches, and renames the rooms that
   * differ. A failed batch or rename is logged and skipped. Logs one counts-only summary
   * line (never a group name).
   *
   * @returns The counts, or null when it already ran (or is running) in this process.
   */
  async run(): Promise<GroupNameBackfillSummary | null> {
    if (this.started) return null;
    this.started = true;
    const { store, lookup, rename } = this.deps;
    const sleep = this.deps.sleep ?? realSleep;
    const groups = store.getAllPortals().filter((portal) => portal.thread_type === 'group');
    const storedName = new Map(groups.map((portal) => [portal.thread_id, portal.name]));
    const ids = [...storedName.keys()];
    const summary: GroupNameBackfillSummary = { checked: ids.length, renamed: 0, failed: 0 };

    for (let from = 0; from < ids.length; from += BATCH_SIZE) {
      if (from > 0) await sleep(BATCH_PAUSE_MS);
      const batch = ids.slice(from, from + BATCH_SIZE);
      let names: Map<string, string> | null;
      try {
        names = await lookup(batch);
      } catch (err) {
        console.warn('[sync] group names: lookup failed:', errorMessage(err));
        names = null;
      }
      if (!names) {
        summary.failed += batch.length;
        continue;
      }
      for (const id of batch) {
        const name = names.get(id);
        if (!name || name === storedName.get(id)) continue;
        try {
          await rename(id, name);
          summary.renamed++;
        } catch (err) {
          summary.failed++;
          console.warn(`[sync] group names: rename of thread=${id} failed:`, errorMessage(err));
        }
      }
    }
    console.log(`[sync] group names: checked=${summary.checked} renamed=${summary.renamed} failed=${summary.failed}`);
    return summary;
  }
}
