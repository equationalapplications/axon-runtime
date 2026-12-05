import { renderGuidance } from '../contract/guidance.js';
import type { GuidanceItem } from '../contract/schema.js';

// GuidanceRead lives in contract/guidance.ts (layering: the harness must not
// import from the service layer). Re-exported here for the store's consumers.
import type { GuidanceRead } from '../contract/guidance.js';
export type { GuidanceRead };

interface Entry {
  revision: number;
  items: GuidanceItem[];
  /** Revision the job's model last observed; starts at 1 (the prompt already carries revision 1). */
  lastReadRevision: number;
}

/**
 * In-memory per-job standing-guidance snapshots (spec D5/D6, invariant 1: the
 * only write surface is the dispatcher's push; the worker's tool only reads).
 * Entries exist for exactly the job's running window: open() at submit,
 * close() when the job's done promise settles.
 */
export class GuidanceStore {
  private readonly jobs = new Map<string, Entry>();

  /** Snapshot starts at REVISION 1 with the dispatch-time guidance ([] when absent). */
  open(jobId: string, guidance: GuidanceItem[] | undefined): void {
    // Defensive copy: callers keep their arrays; the stored snapshot is isolated.
    this.jobs.set(jobId, { revision: 1, items: (guidance ?? []).map((i) => ({ ...i })), lastReadRevision: 1 });
  }

  /**
   * Replace-whole at a new revision. Identical RENDERED bytes do not bump
   * (a dispatcher retry after a network timeout cannot force a re-render).
   * Returns the stored revision, or null when no such job is running.
   */
  update(jobId: string, items: GuidanceItem[]): number | null {
    const entry = this.jobs.get(jobId);
    if (!entry) return null;
    if (renderGuidance(items) === renderGuidance(entry.items)) return entry.revision;
    entry.revision += 1;
    entry.items = items.map((i) => ({ ...i }));
    return entry.revision;
  }

  /**
   * Reads the snapshot and moves the job's last-read marker to the snapshot
   * revision. `changed` compares the snapshot revision to the PRE-read marker,
   * so the FIRST read of a job dispatched with guidance is already "unchanged"
   * (the prompt carries revision 1 verbatim — spec D5/D6).
   */
  read(jobId: string): GuidanceRead | undefined {
    const entry = this.jobs.get(jobId);
    if (!entry) return undefined;
    const changed = entry.revision !== entry.lastReadRevision;
    entry.lastReadRevision = entry.revision;
    return { revision: entry.revision, items: entry.items.map((i) => ({ ...i })), changed };
  }

  close(jobId: string): void {
    this.jobs.delete(jobId);
  }
}
