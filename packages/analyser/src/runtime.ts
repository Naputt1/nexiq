import { spawnSync } from "node:child_process";
import v8 from "node:v8";
import { readMemoryBudget } from "./memory.ts";

/**
 * Re-executes the current CLI entry with a capped V8 old-space and `--expose-gc`.
 *
 * Must be called as the first statement of a CLI entry point. When the process
 * is already running with the expected heap cap and `--expose-gc`, this is a
 * no-op. Otherwise the current process is replaced by an equivalent one started
 * with the required flags.
 */
export function ensureAnalysisRuntime(): void {
  if (process.env.NEXIQ_REEXEC === "1") {
    return;
  }

  const parentHeapMB = readMemoryBudget().parentHeapMB;
  const currentLimitMB = v8.getHeapStatistics().heap_size_limit / 1048576;

  if (
    currentLimitMB <= parentHeapMB * 1.05 &&
    process.execArgv.includes("--expose-gc")
  ) {
    return;
  }

  const reexecArgv = process.execArgv.filter(
    (flag) =>
      !flag.startsWith("--max-old-space-size") && flag !== "--expose-gc",
  );

  const result = spawnSync(
    process.execPath,
    [
      `--max-old-space-size=${parentHeapMB}`,
      "--expose-gc",
      ...reexecArgv,
      process.argv[1]!,
      ...process.argv.slice(2),
    ],
    {
      stdio: "inherit",
      env: { ...process.env, NEXIQ_REEXEC: "1" },
    },
  );

  process.exit(result.status ?? 0);
}
