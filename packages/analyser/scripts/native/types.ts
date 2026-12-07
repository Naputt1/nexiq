/**
 * Dump native TypeScript type declarations and entry points for a project.
 *
 *   pnpm --filter @nexiq/analyser native:types -- \
 *     --root benchmarks/projects/large --out /tmp/types.ndjson
 *
 * One record per file with `fileData.tsTypes` (without the analyser-derived
 * ids) and `fileData.entryPoint`; see `native-types-gate` for the golden
 * comparison. The run also reports single-threaded throughput.
 */
import fs from "node:fs";
import path from "node:path";
import minimist from "minimist";
import { getFiles } from "../../src/analyzer/utils.ts";
import { extractFileFacts, isNativeAvailable } from "./index.ts";

type Args = {
  root?: string;
  out?: string;
  only?: string | string[];
  limit?: number;
  help?: boolean;
};

function usage(message?: string): never {
  if (message) console.error(`native-types: ${message}`);
  console.error(
    "usage: native-types --root <dir> [--out <file>] [--only <substr>]... " +
      "[--limit <n>]",
  );
  process.exit(2);
}

function asArray(value: string | string[] | undefined): string[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function main(): void {
  const rawArgs = process.argv.slice(2);
  const argv = minimist(rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs, {
    string: ["root", "out", "only"],
    boolean: ["help"],
    alias: { h: "help" },
  }) as Args;

  if (argv.help) usage();
  if (!argv.root) usage("--root is required");
  const root = path.resolve(argv.root);
  if (!fs.existsSync(root)) usage(`--root does not exist: ${root}`);
  if (!isNativeAvailable()) {
    console.error(
      "native-types: the native addon is not built. Run " +
        "`pnpm --filter @nexiq/analyser native:build` first.",
    );
    process.exit(2);
  }

  const only = asArray(argv.only);
  const limit = argv.limit === undefined ? Infinity : Number(argv.limit);
  if (!Number.isFinite(limit) && limit !== Infinity) {
    usage("--limit must be a number");
  }

  let files = getFiles(root).sort();
  if (only.length > 0) {
    files = files.filter((file) => only.some((needle) => file.includes(needle)));
  }
  if (files.length > limit) files = files.slice(0, limit);
  if (files.length === 0) usage("no files matched");

  const out = argv.out ? path.resolve(argv.out) : null;
  if (out) fs.mkdirSync(path.dirname(out), { recursive: true });
  const sink = out ? fs.openSync(out, "w") : null;

  let bytes = 0;
  let declarations = 0;
  let entryPoints = 0;
  let filesWithTypes = 0;
  let readMs = 0;
  let extractMs = 0;
  const started = performance.now();

  for (const file of files) {
    const absolute = path.join(root, file);
    const readStart = performance.now();
    const source = fs.readFileSync(absolute, "utf8");
    readMs += performance.now() - readStart;
    bytes += Buffer.byteLength(source);

    const extractStart = performance.now();
    const facts = extractFileFacts(source, absolute);
    extractMs += performance.now() - extractStart;
    declarations += facts.tsTypes.length;
    if (facts.tsTypes.length > 0) filesWithTypes += 1;
    if (facts.entryPoint) entryPoints += 1;

    if (sink !== null) {
      fs.writeSync(
        sink,
        `${JSON.stringify({
          path: `/${file}`,
          tsTypes: facts.tsTypes,
          entryPoint: facts.entryPoint,
        })}\n`,
      );
    }
  }

  if (sink !== null) fs.closeSync(sink);
  const totalMs = performance.now() - started;
  const mib = bytes / 1024 / 1024;
  console.log(
    `native-types: ${files.length} files, ${mib.toFixed(1)} MiB, ` +
      `${declarations} type declarations in ${filesWithTypes} files, ` +
      `${entryPoints} entry points, read ${readMs.toFixed(1)} ms, ` +
      `extract ${extractMs.toFixed(1)} ms ` +
      `(${(files.length / (extractMs / 1000)).toFixed(0)} files/s, ` +
      `${(mib / (extractMs / 1000)).toFixed(1)} MiB/s), ` +
      `total ${totalMs.toFixed(1)} ms` +
      (out ? ` -> ${out}` : ""),
  );
}

main();
