import type { DeepenOutcome } from "./deepen.js";
import { fileRefKey, type FileRef } from "./importIndex.js";

/**
 * Targeted ("closure") deepening for graph-wide tools on index-tier
 * projects: starting from seed files, deepen what the query's graph can
 * reach instead of the whole project. Expansion follows relation edges in
 * each package database plus import hops in both directions, so the walk
 * crosses package boundaries the way the tools themselves do.
 *
 * The planner is storage-agnostic: the caller supplies batch deepening,
 * adjacency reads, and the index-tier predicate. Neighbour reads that throw
 * mark the outcome incomplete instead of aborting — the caller reports the
 * answer as a lower bound rather than falling back to a full deepening.
 */
export interface ClosureDeps {
  /** Deepen one batch; a thrown error counts the whole batch as failed. */
  deepen: (refs: FileRef[]) => Promise<DeepenOutcome | undefined>;
  /**
   * Files adjacent to `refs` (relation counterparties and import/importer
   * hops), as explicit package targets.
   */
  neighbors: (refs: FileRef[]) => Promise<FileRef[]>;
  /** True when the file is stored at the index tier and needs deepening. */
  isIndexFile: (ref: FileRef) => boolean;
}

export interface ClosureDeepenOutcome {
  filesDeepened: number;
  /** Files whose deepening failed (or whose batch threw). */
  filesFailed: number;
  /** Batch files submitted to deepening, successful or not. */
  filesAttempted: number;
  /** The deepening budget ran out with index files still queued. */
  budgetHit: boolean;
  /** An adjacency read threw; part of the graph was not walked. */
  readFailed: boolean;
  /** The whole reachable graph was walked and nothing is missing. */
  completed: boolean;
}

export async function deepenClosure(
  seeds: readonly FileRef[],
  deps: ClosureDeps,
  maxFiles: number,
): Promise<ClosureDeepenOutcome> {
  const seen = new Set<string>();
  let frontier: FileRef[] = [];
  for (const seed of seeds) {
    const key = fileRefKey(seed);
    if (seen.has(key)) continue;
    seen.add(key);
    frontier.push(seed);
  }

  let filesDeepened = 0;
  let filesFailed = 0;
  let filesAttempted = 0;
  let budgetHit = false;
  let readFailed = false;

  while (frontier.length > 0) {
    const batch = frontier.filter((ref) => deps.isIndexFile(ref));
    if (batch.length > 0) {
      const remaining = maxFiles - filesAttempted;
      if (remaining <= 0) {
        budgetHit = true;
        break;
      }
      const take = batch.slice(0, remaining);
      if (take.length < batch.length) budgetHit = true;
      filesAttempted += take.length;
      let outcome: DeepenOutcome | undefined;
      try {
        outcome = await deps.deepen(take);
      } catch {
        outcome = undefined;
      }
      if (outcome) {
        filesDeepened += outcome.filesDeepened;
        filesFailed += outcome.filesFailed;
      } else {
        filesFailed += take.length;
      }
      if (budgetHit) break;
    }

    let neighbors: FileRef[];
    try {
      neighbors = await deps.neighbors(frontier);
    } catch {
      readFailed = true;
      break;
    }
    const next: FileRef[] = [];
    for (const neighbor of neighbors) {
      const key = fileRefKey(neighbor);
      if (seen.has(key)) continue;
      seen.add(key);
      next.push(neighbor);
    }
    frontier = next;
  }

  return {
    filesDeepened,
    filesFailed,
    filesAttempted,
    budgetHit,
    readFailed,
    completed: !budgetHit && !readFailed && filesFailed === 0,
  };
}
