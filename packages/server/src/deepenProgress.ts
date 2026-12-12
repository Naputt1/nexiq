import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Progress reporting for deepening work, scoped to one tool call.
 *
 * The MCP layer wraps a tool call in `runWithDeepenProgress` when the client
 * supplied a `notifications/progress` token (`_meta.progressToken`); the
 * deepener then reports chunk completions through the context without the
 * sink threading through every tool signature. Without a context (WebSocket
 * calls, tests, plain library use) reporting is a no-op and abort checks
 * read false.
 */
export interface DeepenProgressEvent {
  /** Files finished so far in this deepen run. */
  filesDone: number;
  /** Files planned for this deepen run. */
  filesTotal: number;
  /** Human-readable status line for the client. */
  message: string;
}

export interface DeepenProgressContext {
  report: (event: DeepenProgressEvent) => void;
  /** Aborting stops deepening between chunks; the run reports partial. */
  signal?: AbortSignal;
}

const storage = new AsyncLocalStorage<DeepenProgressContext>();

export function runWithDeepenProgress<T>(
  context: DeepenProgressContext,
  fn: () => Promise<T>,
): Promise<T> {
  return storage.run(context, fn);
}

export function getDeepenProgressContext(): DeepenProgressContext | undefined {
  return storage.getStore();
}

/** Emit one progress event; a throwing sink must never fail the deepen. */
export function reportDeepenProgress(event: DeepenProgressEvent): void {
  try {
    storage.getStore()?.report(event);
  } catch {
    // Progress is best-effort: the analysis result matters, not the ping.
  }
}

/** True when the caller's signal asked the deepen to stop. */
export function deepenSignalAborted(): boolean {
  return storage.getStore()?.signal?.aborted ?? false;
}
