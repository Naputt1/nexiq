/**
 * Synthetic monorepo fixture generator for analyser benchmarks.
 *
 * Generates a self-contained workspace under <target-dir>:
 *
 *   <target-dir>/package.json          root workspace ("packages/*")
 *   <target-dir>/tsconfig.json
 *   <target-dir>/packages/app/...      ~60% of files (largest package)
 *   <target-dir>/packages/lib/...      ~30% of files
 *   <target-dir>/packages/ui/...       ~10% of files
 *
 * Each package has src/index.ts (barrel re-exports), src/components/*.tsx
 * (React function components with hooks, JSX and locally-typed props
 * interfaces), src/modules/*.ts (imports/exports/re-exports with
 * intra-package relative imports so resolve has real work) and src/types/*.ts.
 * app imports from both @fixture/lib and @fixture/ui (subpath and root
 * specifiers). Every ~90th file is a larger 2-5 KB file. All content is
 * deterministic for a given --seed (seeded LCG, no new dependencies).
 *
 * Usage:
 *   node src/gen-fixture.ts <target-dir> [--files N] [--seed S] [--force]
 *
 *   --files N   total source files across all packages (default 15000, so
 *               app ends up at ~9000 files)
 *   --seed S    LCG seed (default 1337); same seed + N => identical tree
 *   --force     delete a non-empty <target-dir> and regenerate (refuses to
 *               overwrite without it)
 *
 * N counts source files (.ts/.tsx, including index.ts and type modules);
 * package.json/tsconfig.json files are extra.
 *
 * Smoke test (small N only — the full 15k analysis belongs to the benchmark
 * runner, do not run it here):
 *   node src/gen-fixture.ts /tmp/nexiq-fix300 --files 300
 *   npm run build
 *   node dist/case.js '{"project":"fixture-smoke","mode":"serial","fileWorkerThreads":1,"rep":1,"persist":false,"root":"/tmp/nexiq-fix300"}'
 *   -> expect filesTotal ~300 and resolveErrors 0
 *   (or: node smoke-fixture.mjs --files 300)
 */
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

const DEFAULT_FILES = 15000;
const DEFAULT_SEED = 1337;
/** Files per bucket directory; keeps single directories small. */
const BUCKET_SIZE = 250;

type Rng = () => number;

function createRng(seed: number): Rng {
  let state = seed >>> 0 || 1;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function int(rng: Rng, min: number, max: number): number {
  if (max <= min) {
    return min;
  }
  return min + Math.floor(rng() * (max - min + 1));
}

function chance(rng: Rng, probability: number): boolean {
  return rng() < probability;
}

function pick<T>(rng: Rng, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function pad(n: number): string {
  return String(n).padStart(5, "0");
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Relative import specifier for `toModule` (src-relative, no extension). */
function relImport(fromDir: string, toModule: string): string {
  const toDir = path.posix.dirname(toModule);
  const base = path.posix.basename(toModule);
  const rel = path.posix.relative(fromDir, toDir);
  const prefix = rel === "" ? "./" : `${rel}/`;
  return `${prefix}${base}`;
}

interface PkgSpec {
  /** Directory name under packages/. */
  dir: string;
  /** Workspace package name. */
  name: string;
  /** Capitalized symbol prefix, e.g. "App". */
  cap: string;
  /** Lowercase file-name prefix, e.g. "app". */
  filePrefix: string;
  /** Capitalized component symbol prefix, e.g. "AppPanel". */
  componentCap: string;
  componentFraction: number;
  /** Chance an app component imports a @fixture/lib compute function. */
  crossLibChance: number;
  /** Chance an app component renders a @fixture/ui component. */
  crossUiChance: number;
  /** Chance an app module imports a @fixture/lib compute function. */
  crossModuleChance: number;
}

interface GeneratedRef {
  name: string;
  /** Path relative to the package src dir, without extension. */
  relPath: string;
}

interface TypeFileRef {
  relPath: string;
  names: string[];
}

interface PackageBuild {
  spec: PkgSpec;
  files: Map<string, string>;
  moduleRefs: GeneratedRef[];
  componentRefs: GeneratedRef[];
  indexModuleEntries: GeneratedRef[];
  indexComponentEntries: GeneratedRef[];
}

const PKG_SPECS: PkgSpec[] = [
  {
    dir: "app",
    name: "@fixture/app",
    cap: "App",
    filePrefix: "app",
    componentCap: "AppPanel",
    componentFraction: 0.5,
    crossLibChance: 0.22,
    crossUiChance: 0.16,
    crossModuleChance: 0.12,
  },
  {
    dir: "lib",
    name: "@fixture/lib",
    cap: "Lib",
    filePrefix: "lib",
    componentCap: "LibPanel",
    componentFraction: 0.25,
    crossLibChance: 0,
    crossUiChance: 0,
    crossModuleChance: 0,
  },
  {
    dir: "ui",
    name: "@fixture/ui",
    cap: "Ui",
    filePrefix: "ui",
    componentCap: "UiCard",
    componentFraction: 0.7,
    crossLibChance: 0,
    crossUiChance: 0,
    crossModuleChance: 0,
  },
];

const FIELD_TYPES = [
  "string",
  "number",
  "boolean",
  "string[]",
  "number[]",
  "Date",
  "Record<string, number>",
];

const WORDS = [
  "perf",
  "a11y",
  "reuse",
  "lint",
  "types",
  "router",
  "state",
  "cache",
  "query",
  "forms",
  "theme",
  "i18n",
];

function bucketDir(filePrefix: string, kind: string, index: number): string {
  return `${kind}/g${pad2(Math.floor((index - 1) / BUCKET_SIZE))}`;
}

function buildTypeFile(spec: PkgSpec, index: number, rng: Rng): {
  relPath: string;
  names: string[];
  content: string;
} {
  const n = pad(index);
  const config = `DomainConfig${n}`;
  const entry = `LedgerEntry${n}`;
  const unit = `MetricUnit${n}`;
  const lines = [
    `export interface ${config} {`,
    "  factor: number;",
    "  threshold: number;",
    "  flags: string[];",
    "}",
    "",
    `export interface ${entry} {`,
    "  key: string;",
    "  amount: number;",
    "  updatedAt: string;",
  ];
  if (chance(rng, 0.5)) {
    lines.push("  memo?: string;");
  }
  lines.push("}", "", `export type ${unit} = "ms" | "ratio" | "count";`, "");
  return {
    relPath: `types/${spec.filePrefix}-t-${pad(index)}`,
    names: [config, entry, unit],
    content: `${lines.join("\n")}\n`,
  };
}

interface ModuleParams {
  spec: PkgSpec;
  index: number;
  typeFiles: TypeFileRef[];
  moduleRefs: GeneratedRef[];
  crossLib: PackageBuild | undefined;
  rng: Rng;
}

function buildModule(params: ModuleParams): { relPath: string; content: string } {
  const { spec, index, typeFiles, moduleRefs, crossLib, rng } = params;
  const n = pad(index);
  const fromDir = bucketDir(spec.filePrefix, "modules", index);
  const relPath = `${fromDir}/${spec.filePrefix}-m-${n}`;
  const fnName = `${spec.filePrefix}Compute${n}`;
  const auditName = `${spec.filePrefix}Audit${n}`;
  const constName = `${spec.filePrefix}DefaultOptions${n}`;
  const itemIface = `${spec.cap}Item${n}`;
  const optionsIface = `${spec.cap}Options${n}`;
  const factor = int(rng, 1, 4) + 0.5;
  const threshold = int(rng, 5, 20);

  const imports: string[] = [];
  const body: string[] = [];

  // Intra-package dependency: call an earlier module's compute function.
  let valueExpr = "scaled";
  if (moduleRefs.length > 0) {
    const depCount = chance(rng, 0.5) ? 1 : 2;
    const depIndices = new Set<number>();
    for (let d = 0; d < depCount; d++) {
      depIndices.add(int(rng, 1, moduleRefs.length));
    }
    const deps = [...depIndices].sort((a, b) => a - b);
    const dep0 = moduleRefs[deps[0]! - 1]!;
    imports.push(
      `import { ${dep0.name} } from "${relImport(fromDir, dep0.relPath)}";`,
    );
    body.push(`  const adjusted = ${dep0.name}(scaled, options);`);
    valueExpr = "adjusted";
    // The second dep becomes a re-export line (imports/re-exports exercised).
    if (deps.length > 1) {
      const dep1 = moduleRefs[deps[1]! - 1]!;
      body.push(
        `export { ${dep1.name} } from "${relImport(fromDir, dep1.relPath)}";`,
      );
    }
  }

  // Cross-package import (app modules import @fixture/lib).
  if (crossLib && moduleRefs.length > 0 && chance(rng, spec.crossModuleChance)) {
    const useRoot =
      crossLib.indexModuleEntries.length > 0 && chance(rng, 0.15);
    const ref = useRoot
      ? pick(rng, crossLib.indexModuleEntries)
      : pick(rng, crossLib.moduleRefs);
    const specifier = useRoot ? crossLib.spec.name : `@fixture/lib/${ref.relPath}`;
    imports.push(`import { ${ref.name} } from "${specifier}";`);
    body.push(`  const boosted = ${ref.name}(${valueExpr}, options);`);
    valueExpr = "boosted";
  }


  // Locally imported domain types drive an audit helper.
  let audit = "";
  if (typeFiles.length > 0 && chance(rng, 0.6)) {
    const typeFile = pick(rng, typeFiles);
    const [, entryName, unitName] = typeFile.names;
    imports.push(
      `import type { ${entryName}, ${unitName} } from "${relImport(fromDir, typeFile.relPath)}";`,
    );
    audit = [
      `export function ${auditName}(entries: ${entryName}[], unit: ${unitName}): string {`,
      "  const total = entries.reduce((sum, entry) => sum + entry.amount, 0);",
      '  return `${unit}:${total.toFixed(2)}`;',
      "}",
      "",
    ].join("\n");
  }

  // Every ~20th module is a larger 2-5 KB file.
  let bulk = "";
  if (index % 20 === 0) {
    const fieldCount = 60 + (index % 5) * 15;
    const fields: string[] = [];
    for (let f = 0; f < fieldCount; f++) {
      const type = f === 0 ? "string" : FIELD_TYPES[int(rng, 0, FIELD_TYPES.length - 1)]!;
      fields.push(`  field${f}: ${type};`);
    }
    const profileIface = `${spec.cap}Profile${n}`;
    const rankFn = `${spec.filePrefix}Rank${n}`;
    bulk = [
      `export interface ${profileIface} {`,
      ...fields,
      "}",
      "",
      `export function ${rankFn}(profile: ${profileIface}): number {`,
      "  switch (profile.field0.length % 4) {",
      "    case 0:",
      "      return 10;",
      "    case 1:",
      "      return 20;",
      "    case 2:",
      "      return 30;",
      "    default:",
      "      return 40;",
      "  }",
      "}",
      "",
    ].join("\n");
  }

  const content = [
    ...imports,
    "",
    `export interface ${itemIface} {`,
    "  id: string;",
    "  label: string;",
    "  weight: number;",
    "  enabled: boolean;",
    "  tags: string[];",
    "}",
    "",
    `export interface ${optionsIface} {`,
    "  factor?: number;",
    "  threshold?: number;",
    "}",
    "",
    ...body,
    "",
    `export function ${fnName}(input: number, options?: ${optionsIface}): number {`,
    `  const factor = options?.factor ?? ${factor};`,
    `  const threshold = options?.threshold ?? ${threshold};`,
    "  const scaled = input <= threshold ? input : input * factor;",
    `  return Math.round(${valueExpr} * 100) / 100;`,
    "}",
    "",
    ...(audit ? [audit] : []),
    ...(bulk ? [bulk] : []),
    `export const ${constName}: ${optionsIface} = { factor: ${factor}, threshold: ${threshold} };`,
    "",
  ].join("\n");
  return { relPath, content };
}

interface ComponentParams {
  spec: PkgSpec;
  index: number;
  typeFiles: TypeFileRef[];
  moduleRefs: GeneratedRef[];
  crossLib: PackageBuild | undefined;
  crossUi: PackageBuild | undefined;
  rng: Rng;
}

function buildComponent(params: ComponentParams): {
  relPath: string;
  content: string;
} {
  const { spec, index, typeFiles, moduleRefs, crossLib, crossUi, rng } = params;
  const n = pad(index);
  const fromDir = bucketDir(spec.filePrefix, "components", index);
  const relPath = `${fromDir}/${spec.filePrefix}-c-${n}.tsx`;
  const name = `${spec.componentCap}${n}`;
  const propsIface = `${name}Props`;

  const imports = [`import { useCallback, useMemo, useState } from "react";`];
  const body: string[] = [];

  // Intra-package module usage inside useMemo.
  let summaryDep = "";
  if (moduleRefs.length > 0) {
    const dep = moduleRefs[int(rng, 1, moduleRefs.length) - 1]!;
    imports.push(
      `import { ${dep.name} } from "${relImport(fromDir, dep.relPath)}";`,
    );
    summaryDep = dep.name;
    body.push("    const base = active ? count : count * 0.5;");
    body.push(`    return ${dep.name}(base, { factor: 2 });`);
  }

  // Imported domain type drives an optional prop field.
  let variantType = "";
  if (typeFiles.length > 0 && chance(rng, 0.5)) {
    const typeFile = pick(rng, typeFiles);
    const unitName = typeFile.names[2]!;
    imports.push(
      `import type { ${unitName} } from "${relImport(fromDir, typeFile.relPath)}";`,
    );
    variantType = unitName;
  }

  // Cross-package: app renders a @fixture/ui component.
  let uiName = "";
  if (crossUi && crossUi.componentRefs.length > 0 && chance(rng, spec.crossUiChance)) {
    const useRoot =
      crossUi.indexComponentEntries.length > 0 && chance(rng, 0.15);
    const ref = useRoot
      ? pick(rng, crossUi.indexComponentEntries)
      : pick(rng, crossUi.componentRefs);
    const specifier = useRoot ? crossUi.spec.name : `@fixture/ui/${ref.relPath}`;
    imports.push(`import { ${ref.name} } from "${specifier}";`);
    uiName = ref.name;
  }

  // Cross-package: app calls a @fixture/lib compute function.
  let libName = "";
  if (crossLib && crossLib.moduleRefs.length > 0 && chance(rng, spec.crossLibChance)) {
    const useRoot =
      crossLib.indexModuleEntries.length > 0 && chance(rng, 0.15);
    const ref = useRoot
      ? pick(rng, crossLib.indexModuleEntries)
      : pick(rng, crossLib.moduleRefs);
    const specifier = useRoot ? crossLib.spec.name : `@fixture/lib/${ref.relPath}`;
    imports.push(`import { ${ref.name} } from "${specifier}";`);
    libName = ref.name;
  }

  const propsFields = [
    "  title: string;",
    "  count?: number;",
    "  active?: boolean;",
    ...(variantType ? [`  variant?: ${variantType};`] : []),
    "  onSelect?: (id: string) => void;",
  ];

  // Every ~18th component is a larger 2-5 KB file.
  const highlights: string[] = [];
  if (index % 18 === 0) {
    const count = 24 + (index % 4) * 9;
    for (let h = 0; h < count; h++) {
      highlights.push(WORDS[(index + h) % WORDS.length]!);
    }
  }

  const sectionClass = variantType
    ? '    <section className={`panel panel--${variant ?? "default"} ${expanded ? "is-expanded" : "is-collapsed"}`}>'
    : '    <section className={`panel ${expanded ? "is-expanded" : "is-collapsed"}`}>';

  const content = [
    ...imports,
    "",
    `interface ${propsIface} {`,
    ...propsFields,
    ...(highlights.length > 0
      ? [
          "  theme?: string;",
          "  priority?: number;",
        ]
      : []),
    "}",
    "",
    `export function ${name}({ title, count = 0, active = false${variantType ? ", variant" : ""}${highlights.length > 0 ? ", theme, priority" : ""}, onSelect }: ${propsIface}) {`,
    "  const [expanded, setExpanded] = useState(false);",
    '  const [note, setNote] = useState("");',
    "",
    "  const summary = useMemo(() => {",
    ...(summaryDep
      ? body
      : ["    return active ? count : Math.round(count * 0.5);"]),
    `  }, [active, count${summaryDep ? `, ${summaryDep}` : ""}]);`,
    "",
    ...(libName
      ? [
          `  const weighted = ${libName}(summary, { factor: 1.25 });`,
          "",
        ]
      : []),
    "  const handleToggle = useCallback(() => {",
    "    setExpanded((prev) => !prev);",
    "    onSelect?.(title);",
    "  }, [onSelect, title]);",
    "",
    ...(highlights.length > 0
      ? [
          "  const highlights = [",
          ...highlights.map((w) => `    "${w}",`),
          "  ];",
          "",
        ]
      : []),
    "  return (",
    sectionClass,
    '      <header className="panel__header">',
    '        <h3 className="panel__title">{title}</h3>',
    '        <span className="panel__badge">{active ? "active" : "idle"}</span>',
    "      </header>",
    '      <p className="panel__summary">',
    "        {summary.toFixed(2)}",
    "      </p>",
    ...(libName
      ? [
          '      <p className="panel__weighted">',
          "        {weighted.toFixed(2)}",
          "      </p>",
        ]
      : []),
    ...(uiName ? [`      <${uiName} title={title} count={summary} />`] : []),
    ...(highlights.length > 0
      ? [
          '      <ul className="panel__list">',
          "        {highlights.map((item, i) => (",
          '          <li key={`${item}-${i}`} className="panel__item">',
          "            {item}",
          "          </li>",
          "        ))}",
          "      </ul>",
          '      <nav className="panel__nav" data-theme={theme ?? "light"} data-priority={priority ?? 0}>',
          '        <span className="panel__nav-label">{title}</span>',
          "      </nav>",
        ]
      : []),
    "      <input",
    '        className="panel__note"',
    "        value={note}",
    '        placeholder="Add a note"',
    "        onChange={(event) => setNote(event.target.value)}",
    "      />",
    "      <button",
    '        type="button"',
    '        className="panel__toggle"',
    "        onClick={handleToggle}",
    "      >",
    '        {expanded ? "Collapse" : "Expand"}',
    "      </button>",
    "    </section>",
    "  );",
    "",
    "}",
    "",
  ].join("\n");
  return { relPath, content };
}

function buildPackage(
  spec: PkgSpec,
  count: number,
  rng: Rng,
  cross: { lib?: PackageBuild; ui?: PackageBuild },
): PackageBuild {
  const files = new Map<string, string>();
  const typeCount = Math.min(
    Math.max(2, Math.round(count * 0.05)),
    Math.max(2, count - 3),
  );
  let componentCount = Math.round(count * spec.componentFraction);
  let moduleCount = count - typeCount - componentCount - 1;
  if (moduleCount < 1) {
    componentCount = Math.max(1, count - typeCount - 2);
    moduleCount = Math.max(1, count - typeCount - componentCount - 1);
  }

  const typeFiles: TypeFileRef[] = [];
  for (let t = 1; t <= typeCount; t++) {
    const typeFile = buildTypeFile(spec, t, rng);
    const relPath = `${typeFile.relPath}.ts`;
    files.set(relPath, typeFile.content);
    typeFiles.push({ relPath: typeFile.relPath, names: typeFile.names });
  }

  const moduleRefs: GeneratedRef[] = [];
  for (let m = 1; m <= moduleCount; m++) {
    const mod = buildModule({
      spec,
      index: m,
      typeFiles,
      moduleRefs,
      crossLib: cross.lib,
      rng,
    });
    files.set(`${mod.relPath}.ts`, mod.content);
    moduleRefs.push({
      name: `${spec.filePrefix}Compute${pad(m)}`,
      relPath: mod.relPath,
    });
  }

  const componentRefs: GeneratedRef[] = [];
  for (let c = 1; c <= componentCount; c++) {
    const comp = buildComponent({
      spec,
      index: c,
      typeFiles,
      moduleRefs,
      crossLib: cross.lib,
      crossUi: cross.ui,
      rng,
    });
    files.set(comp.relPath, comp.content);
    componentRefs.push({
      name: `${spec.componentCap}${pad(c)}`,
      relPath: comp.relPath.replace(/\.tsx$/, ""),
    });
  }

  // Barrel re-exports: every 25th module's compute function and every 25th
  // component. Root-specifier cross imports (`@fixture/lib`) resolve against
  // these via the entry candidate, so they stay in sync with imports.
  const indexModuleEntries: GeneratedRef[] = [];
  const indexComponentEntries: GeneratedRef[] = [];
  const indexLines: string[] = [];
  for (const ref of moduleRefs) {
    const index = Number(ref.name.slice(-5));
    if (index % 25 === 0) {
      indexModuleEntries.push(ref);
      indexLines.push(`export { ${ref.name} } from "./${ref.relPath}";`);
    }
  }
  for (const ref of componentRefs) {
    const index = Number(ref.name.slice(-5));
    if (index % 25 === 0) {
      indexComponentEntries.push(ref);
      indexLines.push(`export { ${ref.name} } from "./${ref.relPath}";`);
    }
  }
  files.set(
    "index.ts",
    `${indexLines.length > 0 ? `${indexLines.join("\n")}\n` : "// no re-exports\n"}`,
  );

  return {
    spec,
    files,
    moduleRefs,
    componentRefs,
    indexModuleEntries,
    indexComponentEntries,
  };
}

function writeFixture(targetDir: string, builds: PackageBuild[]): void {
  const writes: { absPath: string; content: string }[] = [];
  const dirs = new Set<string>();

  const add = (absPath: string, content: string) => {
    writes.push({ absPath, content });
    dirs.add(path.dirname(absPath));
  };

  add(
    path.join(targetDir, "package.json"),
    `${JSON.stringify(
      { name: "@fixture/root", private: true, workspaces: ["packages/*"] },
      null,
      2,
    )}\n`,
  );
  add(
    path.join(targetDir, "tsconfig.json"),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          jsx: "react-jsx",
          strict: true,
          skipLibCheck: true,
        },
        include: ["packages/*/src/**/*"],
      },
      null,
      2,
    )}\n`,
  );

  for (const build of builds) {
    const pkgDir = path.join(targetDir, "packages", build.spec.dir);
    const srcDir = path.join(pkgDir, "src");
    add(
      path.join(pkgDir, "package.json"),
      `${JSON.stringify(
        {
          name: build.spec.name,
          version: "1.0.0",
          main: "./src/index.ts",
        },
        null,
        2,
      )}\n`,
    );
    for (const [relPath, content] of build.files) {
      add(path.join(srcDir, ...relPath.split("/")), content);
    }
  }

  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
  }
  for (const { absPath, content } of writes) {
    fs.writeFileSync(absPath, content);
  }
}

interface CliArgs {
  targetDir: string;
  files: number;
  seed: number;
  force: boolean;
}

function parsePositive(raw: string | undefined, flag: string): number {
  const value = Number.parseInt(raw ?? "", 10);
  if (Number.isNaN(value) || value < 1) {
    throw new Error(`Invalid ${flag} value: ${raw}`);
  }
  return value;
}

function parseCli(argv: string[]): CliArgs {
  const args: CliArgs = {
    targetDir: "",
    files: DEFAULT_FILES,
    seed: DEFAULT_SEED,
    force: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    const eq = raw.indexOf("=");
    const flag = eq !== -1 ? raw.slice(0, eq) : raw;
    const inline = eq !== -1 ? raw.slice(eq + 1) : undefined;
    const next = (): string | undefined => inline ?? argv[++i];
    switch (flag) {
      case "--files":
        args.files = parsePositive(next(), "--files");
        break;
      case "--seed":
        args.seed = parsePositive(next(), "--seed");
        break;
      case "--force":
        args.force = true;
        break;
      default:
        if (flag.startsWith("--")) {
          throw new Error(`Unknown flag: ${flag}`);
        }
        if (args.targetDir) {
          throw new Error("Multiple target directories given");
        }
        args.targetDir = raw;
    }
  }
  if (!args.targetDir) {
    throw new Error(
      "Usage: node src/gen-fixture.ts <target-dir> [--files N] [--seed S] [--force]",
    );
  }
  return args;
}

function main(): void {
  const args = parseCli(process.argv.slice(2));
  const targetDir = path.resolve(args.targetDir);

  if (fs.existsSync(targetDir)) {
    const nonEmpty = fs.readdirSync(targetDir).length > 0;
    if (nonEmpty && !args.force) {
      throw new Error(
        `Target dir ${targetDir} already exists and is not empty; pass --force to overwrite`,
      );
    }
    if (nonEmpty) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
  }
  fs.mkdirSync(targetDir, { recursive: true });

  const rng = createRng(args.seed);
  const appCount = Math.round(args.files * 0.6);
  const libCount = Math.round(args.files * 0.3);
  const uiCount = Math.max(1, args.files - appCount - libCount);
  const counts = new Map<PkgSpec, number>([
    [PKG_SPECS[0]!, appCount],
    [PKG_SPECS[1]!, libCount],
    [PKG_SPECS[2]!, uiCount],
  ]);

  const started = performance.now();
  const builds: PackageBuild[] = [];
  // lib and ui first: app's cross imports reference their generated symbols.
  for (const spec of [PKG_SPECS[1]!, PKG_SPECS[2]!, PKG_SPECS[0]!]) {
    builds.push(
      buildPackage(spec, counts.get(spec)!, rng, {
        lib: spec.dir === "app" ? builds[0] : undefined,
        ui: spec.dir === "app" ? builds[1] : undefined,
      }),
    );
  }
  writeFixture(targetDir, builds);
  const elapsedS = (performance.now() - started) / 1000;

  const written = builds.reduce((sum, b) => sum + b.files.size, 0);
  console.log(
    `Generated ${written} source files in ${targetDir} in ${elapsedS.toFixed(1)}s (seed ${args.seed})`,
  );
  for (const build of builds) {
    console.log(
      `  ${build.spec.dir}: ${build.files.size} files (${
        Math.round((build.files.size / written) * 1000) / 10
      }%), ${build.componentRefs.length} components, ${build.moduleRefs.length} modules`,
    );
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
