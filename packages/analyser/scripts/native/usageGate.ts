/**
 * M5 fidelity gate: native usage-relation edges vs a golden dump.
 *
 *   pnpm --filter @nexiq/analyser golden:dump -- \
 *     --root benchmarks/projects/large --out /tmp/golden/large --output sqlite
 *   pnpm --filter @nexiq/analyser native:usage-gate -- \
 *     --dump /tmp/golden/large --root benchmarks/projects/large
 *
 * Per file, every `usage-*` edge is compared exactly on
 * `{from_id,to_id,kind,line,column,data_json}`. `re-export` and
 * `dynamic-import` are cross-file/resolution work owned by M6 and are counted
 * separately, never compared.
 *
 * The gate also asserts the block-scoped destructuring quirk: a destructuring
 * pattern whose variable is block-placed must not produce a prop usage edge
 * (the JS collector's `getVariable(loc)` resolves to the hidden block variable
 * there and bails out).
 *
 * Exit codes: 0 exact, 1 contract diff, 2 usage/setup error.
 */
import fs from "node:fs";
import path from "node:path";
import minimist from "minimist";
import { readDumpFile, readManifest } from "../golden/format.ts";
import type { ManifestFile } from "../golden/format.ts";
import { extractFileFacts, isNativeAvailable } from "./index.ts";
import type { NativeRelation } from "./index.ts";
import { PackageJson } from "../../src/db/packageJson.ts";

type Args = {
  dump?: string;
  root?: string;
  only?: string | string[];
  limit?: number;
  "max-details"?: number;
  diffs?: string;
  help?: boolean;
};

type RelationKey = {
  from: string;
  to: string;
  kind: string;
  line: number;
  column: number;
};

type DependencyStats = {
  seen: number;
  resolved: number;
  direct: number;
  unresolved: number;
  usage: Map<string, { count: number; files: Set<string> }>;
  unresolvedSamples: Array<{ file: string; owner: string; name: string; valueId: string }>;
};

function usage(message?: string): never {
  if (message) console.error(message);
  console.error(
    "usage: native:usage-gate --dump <golden dir> --root <project dir> " +
      "[--only <path>] [--limit <n>] [--max-details <n>] [--diffs <json path>]",
  );
  process.exit(2);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function relKey(relation: {
  from_id: string;
  to_id: string;
  kind: string;
  line: number;
  column: number;
}): string {
  return `${relation.from_id}|${relation.to_id}|${relation.kind}|${relation.line}|${relation.column}`;
}

function keyRecord(relation: {
  from_id: string;
  to_id: string;
  kind: string;
  line: number;
  column: number;
}): RelationKey & { data_json: unknown } {
  return {
    from: relation.from_id,
    to: relation.to_id,
    kind: relation.kind,
    line: relation.line,
    column: relation.column,
    data_json: (relation as { data_json?: unknown }).data_json,
  };
}

function dataJson(relation: { data_json?: unknown }): string {
  return JSON.stringify(relation.data_json ?? null);
}

function collectIds(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectIds(item, out);
    return;
  }
  const record = asRecord(value);
  if (!record) return;
  if (typeof record.id === "string") out.add(record.id);
  for (const child of Object.values(record)) collectIds(child, out);
}

function collectBlockedPatternLocs(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectBlockedPatternLocs(item, out);
    return;
  }
  const record = asRecord(value);
  if (!record) return;
  const name = asRecord(record.name);
  const loc = asRecord(record.loc);
  if (
    name &&
    (name.type === "object" || name.type === "array") &&
    loc &&
    typeof loc.line === "number" &&
    typeof loc.column === "number"
  ) {
    out.add(`${loc.line}@${loc.column}`);
  }
  for (const child of Object.values(record)) collectBlockedPatternLocs(child, out);
}

function idKind(id: string, idKinds: Map<string, string>): string {
  const kind = idKinds.get(id);
  if (kind) return kind;
  if (id.includes(":state:")) return "state";
  if (id.includes(":callhook:")) return "hook";
  if (id.includes(":ref:")) return "ref";
  if (id.includes(":memo:")) return "memo";
  if (id.includes(":callback:")) return "callback";
  if (id.includes(":prop:")) return "prop";
  if (id.startsWith("symbol:import:")) return "import";
  if (/^[0-9a-f]+:/.test(id)) return "prop";
  return "unresolved";
}

function scanRenderDependencies(
  render: unknown,
  file: string,
  usageIds: Set<string>,
  ids: Set<string>,
  idKinds: Map<string, string>,
  labels: Set<string>,
  stats: DependencyStats,
): void {
  const record = asRecord(render);
  if (!record) return;
  const owner = typeof record.id === "string" ? record.id : "";
  const dependencies = Array.isArray(record.dependencies)
    ? record.dependencies
    : record.dependencies === undefined
      ? []
      : [record.dependencies];
  for (const dependency of dependencies) {
    const dep = asRecord(dependency);
    const valueId = dep && typeof dep.valueId === "string" ? dep.valueId : null;
    if (!valueId) continue;
    stats.seen++;
    const name = dep && typeof dep.name === "string" ? dep.name : "";
    const value = dep ? asRecord(dep.value) : null;
    const refNames: string[] = [];
    if (value && typeof value.name === "string") refNames.push(value.name);
    if (value && Array.isArray(value.names)) {
      for (const item of value.names) {
        if (typeof item === "string") refNames.push(item);
      }
    }
    const kind = idKind(valueId, idKinds);
    if (
      usageIds.has(valueId) ||
      labels.has(name) ||
      refNames.some((item) => labels.has(item))
    ) {
      stats.resolved++;
      const entry = stats.usage.get(kind) ?? { count: 0, files: new Set<string>() };
      entry.count++;
      entry.files.add(file);
      stats.usage.set(kind, entry);
    } else if (ids.has(valueId)) {
      stats.direct++;
    } else {
      stats.unresolved++;
      if (stats.unresolvedSamples.length < 20) {
        stats.unresolvedSamples.push({
          file,
          owner,
          name,
          valueId,
        });
      }
    }
  }
  for (const child of Object.values(record.children ?? {})) {
    scanRenderDependencies(child, file, usageIds, ids, idKinds, labels, stats);
  }
}

function walkVars(
  value: unknown,
  file: string,
  usageIds: Set<string>,
  ids: Set<string>,
  idKinds: Map<string, string>,
  labels: Set<string>,
  stats: DependencyStats,
  reactMissing: Array<{ file: string; id: string; name: string }>,
): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      walkVars(item, file, usageIds, ids, idKinds, labels, stats, reactMissing);
    }
    return;
  }
  const record = asRecord(value);
  if (!record) return;
  if (record.kind === undefined) {
    for (const child of Object.values(record)) {
      walkVars(child, file, usageIds, ids, idKinds, labels, stats, reactMissing);
    }
    return;
  }
  scanRenderDependencies(record.render, file, usageIds, ids, idKinds, labels, stats);
  if (record.children !== undefined) {
    scanRenderDependencies(
      { children: record.children },
      file,
      usageIds,
      ids,
      idKinds,
      labels,
      stats,
    );
  }
  const reactDeps = record.reactDeps;
  if (Array.isArray(reactDeps)) {
    for (const dep of reactDeps) {
      const depRecord = asRecord(dep);
      const id = depRecord && typeof depRecord.id === "string" ? depRecord.id : null;
      if (!id) continue;
      stats.seen++;
      if (usageIds.has(id) || labels.has(depRecord && typeof depRecord.name === "string" ? depRecord.name : "")) {
        stats.resolved++;
        const kind = idKind(id, idKinds);
        const entry = stats.usage.get(kind) ?? { count: 0, files: new Set<string>() };
        entry.count++;
        entry.files.add(file);
        stats.usage.set(kind, entry);
      } else if (ids.has(id)) {
        stats.direct++;
      } else {
        const label = depRecord && typeof depRecord.name === "string" ? depRecord.name : "";
        if (labels.has(label)) {
          stats.resolved++;
        } else {
          stats.unresolved++;
        }
        if (reactMissing.length < 20) {
          reactMissing.push({ file, id, name: label });
        }
      }
    }
  }
  for (const child of Object.values(record.var ?? {})) {
    walkVars(child, file, usageIds, ids, idKinds, labels, stats, reactMissing);
  }
}

function main(): void {
  const rawArgs = process.argv.slice(2);
  const args = minimist<Args>(rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs);
  if (args.help) usage();
  if (!args.dump || !args.root) usage("--dump and --root are required");
  if (!isNativeAvailable()) usage("native addon is not built");
  const dumpDir = path.resolve(args.dump);
  const root = path.resolve(args.root);
  const manifest = readManifest(dumpDir);
  const only = args.only === undefined ? [] : Array.isArray(args.only) ? args.only : [args.only];
  const limit = args.limit === undefined ? Infinity : args.limit;
  const maxDetails = args["max-details"] ?? 20;
  const packages = new PackageJson(root);
  const bySource = new Map<string, ManifestFile>(
    manifest.files.map((file) => [file.sourcePath ?? file.path, file]),
  );
  const exportCache = new Map<string, string | undefined>();

  function resolveExport(
    source: string,
    importedName: string | null,
    type: string,
    visited = new Set<string>(),
  ): string | undefined {
    if (type === "namespace") return undefined;
    const target = bySource.get(source);
    if (!target) return undefined;
    const data = readDumpFile(dumpDir, target) as {
      fileData?: Record<string, unknown>;
    };
    const fileData = data.fileData ?? {};
    const exports = asRecord(fileData.export) ?? {};
    const usable = (record: unknown): record is Record<string, unknown> => {
      const entry = asRecord(record);
      return !!entry && entry.exportKind !== "type";
    };
    if (type === "default") {
      for (const record of Object.values(exports)) {
        if (usable(record) && record.type === "default" && typeof record.id === "string") {
          return record.id;
        }
      }
      return undefined;
    }
    const match = exports[importedName ?? ""];
    if (usable(match) && typeof match.id === "string") return match.id;
    if (visited.has(source)) return undefined;
    visited.add(source);
    const starExports = fileData.starExports;
    if (!Array.isArray(starExports)) return undefined;
    const prefix = target.path.slice(
      0,
      target.path.length - (target.sourcePath ?? target.path).length,
    );
    for (const star of starExports) {
      const starRecord = asRecord(star);
      const starSource =
        typeof star === "string" ? star : starRecord && typeof starRecord.source === "string"
          ? starRecord.source
          : null;
      if (!starSource) continue;
      const starTarget = [starSource, prefix + starSource]
        .map((candidate) => bySource.get(candidate))
        .find((candidate): candidate is ManifestFile => !!candidate);
      if (!starTarget) continue;
      const id = resolveExport(
        starTarget.sourcePath ?? starTarget.path,
        importedName,
        type,
        visited,
      );
      if (id) return id;
    }
    return undefined;
  }

  const stats = {
    files: 0,
    filesCompared: 0,
    filesDiff: 0,
    expected: 0,
    actual: 0,
    missing: 0,
    extra: 0,
    field: 0,
    byKind: new Map<
      string,
      { expected: number; actual: number; missing: number; extra: number; field: number }
    >(),
    reExports: 0,
    dynamicImports: 0,
    blockBlockedPatterns: 0,
    blockBlockedViolations: 0,
  };
  const dependencies: DependencyStats = {
    seen: 0,
    resolved: 0,
    direct: 0,
    unresolved: 0,
    usage: new Map(),
    unresolvedSamples: [],
  };
  const reactMissing: Array<{ file: string; id: string; name: string }> = [];
  const details: string[] = [];
  const diffRecords: Array<{
    file: string;
    status: "missing" | "extra" | "field";
    key: string;
    kind: string;
    expected: NativeRelation | null;
    actual: NativeRelation | null;
    sourceLine: string;
  }> = [];

  for (const entry of manifest.files) {
    if (only.length && !only.some((value) => entry.path.includes(value))) continue;
    if (stats.files >= limit) break;
    stats.files++;
    const golden = readDumpFile(dumpDir, entry) as {
      fileData?: Record<string, unknown>;
      blockedVars?: unknown;
    };
    const fileData = golden.fileData ?? {};
    const relations = Array.isArray(fileData.relations)
      ? (fileData.relations as NativeRelation[])
      : [];
    const expectedUsage = relations.filter((relation) => relation.kind.startsWith("usage-"));
    stats.reExports += relations.filter((relation) => relation.kind === "re-export").length;
    stats.dynamicImports += relations.filter(
      (relation) => relation.kind === "dynamic-import",
    ).length;

    const sourcePath = entry.sourcePath ?? entry.path;
    const source = fs.readFileSync(path.join(root, entry.path), "utf8");
    const sourceLines = source.split(/\r?\n/);
    const imports = asRecord(fileData.import) ?? {};
    const workspaceImports: string[] = [];
    const workspaceExports: Record<string, string> = {};
    for (const [localName, value] of Object.entries(imports)) {
      const record = asRecord(value);
      if (!record) continue;
      const sourceName = record.source;
      const importedName = record.importedName;
      const type = record.type;
      if (typeof sourceName !== "string" || typeof type !== "string") continue;
      if (packages.isDependency(sourceName, path.join(root, entry.path))) continue;
      workspaceImports.push(localName);
      const imported = typeof importedName === "string" ? importedName : null;
      const cacheKey = `${sourceName}\u0000${type}\u0000${imported ?? ""}\u0000${record.importKind === "type"}`;
      let id = exportCache.get(cacheKey);
      if (id === undefined && !exportCache.has(cacheKey)) {
        id = resolveExport(sourceName, imported, type);
        exportCache.set(cacheKey, id);
      }
      if (id) workspaceExports[localName] = id;
    }

    const facts = extractFileFacts(source, sourcePath, workspaceImports, workspaceExports);
    const actualUsage = facts.relations.filter((relation) => relation.kind.startsWith("usage-"));
    stats.filesCompared++;
    stats.expected += expectedUsage.length;
    stats.actual += actualUsage.length;
    const expectedMap = new Map(expectedUsage.map((relation) => [relKey(relation), relation]));
    const actualMap = new Map(actualUsage.map((relation) => [relKey(relation), relation]));
    let missing = 0;
    let extra = 0;
    let field = 0;
    const bump = (kind: string, key: keyof (typeof stats.byKind extends Map<string, infer T> ? T : never)) => {
      const value = stats.byKind.get(kind) ?? {
        expected: 0,
        actual: 0,
        missing: 0,
        extra: 0,
        field: 0,
      };
      value[key]++;
      stats.byKind.set(kind, value);
    };
    for (const relation of expectedUsage) {
      const row = stats.byKind.get(relation.kind) ?? {
        expected: 0,
        actual: 0,
        missing: 0,
        extra: 0,
        field: 0,
      };
      row.expected++;
      stats.byKind.set(relation.kind, row);
    }
    for (const relation of actualUsage) {
      const row = stats.byKind.get(relation.kind) ?? {
        expected: 0,
        actual: 0,
        missing: 0,
        extra: 0,
        field: 0,
      };
      row.actual++;
      stats.byKind.set(relation.kind, row);
    }
    for (const [key, relation] of expectedMap) {
      const actual = actualMap.get(key);
      if (!actual) {
        missing++;
        bump(relation.kind, "missing");
        if (details.length < maxDetails) {
          details.push(
            `MISS ${entry.path} ${key} ${JSON.stringify(keyRecord(relation))}`,
          );
        }
        diffRecords.push({
          file: entry.path,
          status: "missing",
          key,
          kind: relation.kind,
          expected: relation,
          actual: null,
          sourceLine: sourceLines[relation.line - 1] ?? "",
        });
        continue;
      }
      if (dataJson(relation) !== dataJson(actual)) {
        field++;
        bump(relation.kind, "field");
        if (details.length < maxDetails) {
          details.push(
            `FIELD ${entry.path} ${key}\n  expected ${dataJson(relation)}\n  actual   ${dataJson(actual)}`,
          );
        }
        diffRecords.push({
          file: entry.path,
          status: "field",
          key,
          kind: relation.kind,
          expected: relation,
          actual,
          sourceLine: sourceLines[relation.line - 1] ?? "",
        });
      }
    }
    for (const [key, relation] of actualMap) {
      if (!expectedMap.has(key)) {
        extra++;
        bump(relation.kind, "extra");
        if (details.length < maxDetails) {
          details.push(
            `EXTRA ${entry.path} ${key} ${JSON.stringify(keyRecord(relation))}`,
          );
        }
        diffRecords.push({
          file: entry.path,
          status: "extra",
          key,
          kind: relation.kind,
          expected: null,
          actual: relation,
          sourceLine: sourceLines[relation.line - 1] ?? "",
        });
      }
    }

    const blocked = new Set<string>();
    collectBlockedPatternLocs(golden.blockedVars, blocked);
    for (const loc of blocked) {
      stats.blockBlockedPatterns++;
      const [line, column] = loc.split("@").map(Number);
      if (
        expectedUsage.some(
          (relation) =>
            relation.from_id.includes(":prop:") &&
            relation.line === line &&
            relation.column === column,
        )
      ) {
        stats.blockBlockedViolations++;
      }
    }

    if (missing || extra || field) {
      stats.filesDiff++;
    }
    stats.missing += missing;
    stats.extra += extra;
    stats.field += field;

    const ids = new Set<string>();
    collectIds(fileData.var, ids);
    const idKinds = new Map<string, string>();
    for (const id of ids) {
      const match = /:([a-z]+):/.exec(id);
      if (match) idKinds.set(id, match[1]!);
    }
    const usageIds = new Set(expectedUsage.map((relation) => relation.from_id));
    const labels = new Set<string>();
    for (const relation of expectedUsage) {
      const data = asRecord(relation.data_json);
      if (data && typeof data.displayLabel === "string") {
        labels.add(data.displayLabel);
        labels.add(data.displayLabel.split(/[.[?]/)[0]!);
      }
    }
    walkVars(
      fileData.var,
      entry.path,
      usageIds,
      ids,
      idKinds,
      labels,
      dependencies,
      reactMissing,
    );
  }

  console.log("usage edges");
  console.log(
    "  kind                       expected   actual   missing   extra   field",
  );
  for (const [kind, row] of [...stats.byKind].sort()) {
    console.log(
      `  ${kind.padEnd(24)} ${String(row.expected).padStart(8)} ${String(row.actual).padStart(8)} ` +
        `${String(row.missing).padStart(9)} ${String(row.extra).padStart(7)} ${String(row.field).padStart(7)}`,
    );
  }
  console.log(
    `  ${"total".padEnd(24)} ${String(stats.expected).padStart(8)} ${String(stats.actual).padStart(8)} ` +
      `${String(stats.missing).padStart(9)} ${String(stats.extra).padStart(7)} ${String(stats.field).padStart(7)}`,
  );
  console.log(
    `\nfiles: ${stats.filesCompared} compared, ${stats.filesDiff} with usage-edge diffs`,
  );
  console.log(
    `M6 cross-file kinds (not compared): re-export ${stats.reExports}, dynamic-import ${stats.dynamicImports}`,
  );
  console.log(
    `block-scoped destructuring skip: ${stats.blockBlockedPatterns} blocked patterns, ` +
      `${stats.blockBlockedViolations} prop-edge violations`,
  );

  console.log("\ndependency valueIds reached through usage edges");
  console.log(`  seen ${dependencies.seen}, usage ${dependencies.resolved}, direct ${dependencies.direct}, residual ${dependencies.unresolved}`);
  for (const [kind, entry] of [...dependencies.usage].sort()) {
    console.log(`  ${kind}: ${entry.count} in ${entry.files.size} files`);
  }
  if (reactMissing.length) {
    console.log("\nresidual reactDeps ids");
    for (const item of reactMissing) {
      console.log(`  ${item.file} ${item.name} ${item.id}`);
    }
  }
  if (dependencies.unresolvedSamples.length) {
    console.log("\nresidual dependency samples");
    for (const item of dependencies.unresolvedSamples) {
      console.log(`  ${item.file} ${item.owner} ${item.name} ${item.valueId}`);
    }
  }
  if (details.length) {
    console.log("\nfirst diffs");
    for (const detail of details) console.log(detail);
  }
  if (args.diffs) {
    fs.writeFileSync(args.diffs, JSON.stringify(diffRecords, null, 2));
    console.log(`\nwrote ${diffRecords.length} diffs to ${args.diffs}`);
  }

  const exact =
    stats.missing === 0 &&
    stats.extra === 0 &&
    stats.field === 0 &&
    stats.blockBlockedViolations === 0 &&
    dependencies.unresolved === 0;
  process.exit(exact ? 0 : 1);
}

main();
