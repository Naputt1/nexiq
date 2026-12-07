import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  canonicalSourcePath,
  compareManifestPaths,
  DUMP_FORMAT_VERSION,
  encodePathSegment,
  encodeSourcePath,
  GoldenDumpIntegrityError,
  type BlockedVars,
  type GoldenManifest,
  readManifest,
  sha256,
  STRIPPED_FIELDS,
  stripVolatileFields,
  verifyManifest,
  writeDumpFile,
  writeManifest,
} from "./format.ts";
import {
  categoryForPointer,
  diffDumps,
  escapePointerSegment,
  formatDiff,
  jsonPointer,
  runDiffCli,
} from "./diff.ts";
import { runDumpCli } from "./dump.ts";

const tempRoots: string[] = [];

function tempDir(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nexiq-golden-${name}-`));
  tempRoots.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempRoots) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runHeader(output: "sqlite" | "memory" = "memory") {
  return {
    formatVersion: DUMP_FORMAT_VERSION,
    gitRev: "test",
    node: process.version,
    threads: 1,
    output,
    filesAnalysed: 0,
    filesWritten: 0,
    totalBytes: 0,
    stripped: [...STRIPPED_FIELDS],
  };
}

function writeFixtureDump(
  dir: string,
  files: { path: string; fileData: Record<string, unknown>; blockedVars?: BlockedVars }[],
): GoldenManifest {
  const entries = files.map((file) =>
    writeDumpFile(dir, file.path, {
      fileData: file.fileData,
      blockedVars: file.blockedVars ?? {},
    }),
  );
  entries.sort(compareManifestPaths);
  const manifest: GoldenManifest = {
    run: {
      ...runHeader(),
      filesAnalysed: files.length,
      filesWritten: files.length,
    },
    files: entries,
  };
  writeManifest(dir, manifest);
  return manifest;
}

function fixtureFileData(): Record<string, unknown> {
  return {
    path: "/src/App.tsx",
    fingerPrint: "123:456",
    hash: "abc123",
    package_id: "sample@1.0.0",
    import: {
      react: {
        localName: "React",
        importedName: "default",
        source: "react",
        type: "default",
        importKind: "value",
      },
    },
    export: {
      e1: {
        id: "e1",
        name: "App",
        type: "default",
        exportKind: "component",
      },
    },
    starExports: [],
    defaultExport: "e1",
    tsTypes: {},
    var: {
      v1: {
        id: "v1",
        name: {
          type: "identifier",
          name: "App",
          loc: { line: 1, column: 9 },
          id: "n1",
        },
        type: "function",
        kind: "component",
        file: "/src/App.tsx",
        loc: { line: 1, column: 0 },
        scope: { start: { line: 1, column: 0 }, end: { line: 9, column: 0 } },
        dependencies: {},
        var: {},
        children: {
          c1: {
            id: "c1",
            tag: "div",
            instanceId: "i1",
            dependencies: [],
            renderIndex: 0,
            kind: "jsx",
            loc: { line: 2, column: 2 },
            children: {},
          },
        },
      },
    },
    relations: [
      {
        from_id: "v1",
        to_id: "c1",
        kind: "render",
        line: 2,
        column: 4,
      },
    ],
  };
}

describe("path encoding", () => {
  it("keeps unicode, spaces, and case distinct", () => {
    const paths = [
      "/src/App.tsx",
      "/src/app.tsx",
      "/src/A B/日本 語.tsx",
      "/src/a b/日本 語.tsx",
      "/src/../App.tsx",
    ];
    const encoded = paths.map(encodeSourcePath);
    expect(new Set(encoded).size).toBe(paths.length);
    expect(encoded[0]).not.toBe(encoded[1]);
  });

  it("uses only filesystem-safe ASCII segments", () => {
    const encoded = encodeSourcePath("/a b/日本/Λ/App.tsx");
    for (const segment of encoded.split("/")) {
      expect(segment).toMatch(/^[A-Za-z0-9._%-]+$/);
      expect(segment.length).toBeLessThanOrEqual(255);
      expect(segment).not.toBe(".");
      expect(segment).not.toBe("..");
    }
  });

  it("is deterministic and builds canonical workspace paths", () => {
    expect(encodePathSegment("same")).toBe(encodePathSegment("same"));
    expect(canonicalSourcePath("webapp/channels", "/src/App.tsx")).toBe(
      "/webapp/channels/src/App.tsx",
    );
    expect(canonicalSourcePath("", "/src/App.tsx")).toBe("/src/App.tsx");
    expect(canonicalSourcePath(".", "/src/App.tsx")).toBe("/src/App.tsx");
  });
});

describe("json pointers and categories", () => {
  it("escapes reference tokens", () => {
    expect(escapePointerSegment("a/b~c")).toBe("a~1b~0c");
    expect(jsonPointer(["var", "a/b", "x~y", 3])).toBe(
      "/var/a~1b/x~0y/3",
    );
  });

  it("groups pointers by top-level category", () => {
    expect(categoryForPointer("/var/v1/name")).toBe("var");
    expect(categoryForPointer("/import/react")).toBe("import");
    expect(categoryForPointer("/export/e1")).toBe("export");
    expect(categoryForPointer("/tsTypes/T1")).toBe("tsTypes");
    expect(categoryForPointer("/relations/0/line")).toBe("relations");
    expect(categoryForPointer("/blockScopes/0")).toBe("blockScopes");
    expect(categoryForPointer("/defaultExport")).toBe("defaultExport");
    expect(categoryForPointer("/starExports/0")).toBe("starExports");
    expect(categoryForPointer("/entryPoint/kind")).toBe("entryPoint");
    expect(categoryForPointer("/something/else")).toBe("other");
    expect(categoryForPointer("")).toBe("other");
  });
});

describe("manifest and checksums", () => {
  it("writes a verifiable manifest", () => {
    const dir = tempDir("manifest");
    const manifest = writeFixtureDump(dir, [
      { path: "/src/App.tsx", fileData: fixtureFileData() },
    ]);
    const entry = manifest.files[0]!;
    const bytes = fs.readFileSync(path.join(dir, entry.dump));
    expect(entry.dumpChecksum).toBe(sha256(bytes));
    expect(entry.hash).toBe("abc123");
    expect(() => verifyManifest(dir, readManifest(dir))).not.toThrow();
  });

  it("fails loudly when a dump file is modified", () => {
    const dir = tempDir("corrupt");
    const manifest = writeFixtureDump(dir, [
      { path: "/src/App.tsx", fileData: fixtureFileData() },
    ]);
    const entry = manifest.files[0]!;
    fs.appendFileSync(path.join(dir, entry.dump), " ");
    expect(() => diffDumps(dir, dir)).toThrow(GoldenDumpIntegrityError);
  });

  it("strips only the documented volatile fields in place", () => {
    const stripped = stripVolatileFields(fixtureFileData() as never);
    expect(stripped).not.toHaveProperty("fingerPrint");
    expect(stripped).not.toHaveProperty("package_id");
    expect(Object.keys(stripped)).toEqual([
      "path",
      "hash",
      "import",
      "export",
      "starExports",
      "defaultExport",
      "tsTypes",
      "var",
      "relations",
    ]);
  });
});

describe("diff", () => {
  it("reports identical dumps as clean", () => {
    const expected = tempDir("clean-expected");
    const actual = tempDir("clean-actual");
    writeFixtureDump(expected, [
      { path: "/src/App.tsx", fileData: fixtureFileData() },
    ]);
    writeFixtureDump(actual, [
      { path: "/src/App.tsx", fileData: fixtureFileData() },
    ]);
    const result = diffDumps(expected, actual);
    expect(result.clean).toBe(true);
    expect(result.summary.filesCompared).toBe(1);
    expect(result.summary.filesDiffering).toBe(0);
  });

  it("pins the expected pointers for a mutated var name, render child, and relation", () => {
    const expected = tempDir("mutate-expected");
    const actual = tempDir("mutate-actual");
    writeFixtureDump(expected, [
      { path: "/src/App.tsx", fileData: fixtureFileData() },
    ]);

    const mutated = JSON.parse(JSON.stringify(fixtureFileData())) as {
      var: Record<string, { name: { name: string }; children: Record<string, { tag: string }> }>;
      relations: { line: number }[];
    };
    mutated.var.v1!.name.name = "Renamed";
    mutated.var.v1!.children.c1!.tag = "span";
    mutated.relations[0]!.line = 99;
    writeFixtureDump(actual, [{ path: "/src/App.tsx", fileData: mutated as never }]);

    const result = diffDumps(expected, actual);
    expect(result.clean).toBe(false);
    expect(result.summary.filesDiffering).toBe(1);
    expect(result.summary.byCategory.var).toBe(2);
    expect(result.summary.byCategory.relations).toBe(1);
    const pointers = result.fileDiffs[0]!.changes.map((change) => change.pointer);
    expect(pointers).toContain("/var/v1/name/name");
    expect(pointers).toContain("/var/v1/children/c1/tag");
    expect(pointers).toContain("/relations/0/line");
    expect(formatDiff(result, expected, actual)).toContain("FAIL: dumps differ");
    expect(formatDiff(result, expected, actual, 1)).toContain("... 2 more");
  });

  it("honours the --only filter", () => {
    const expected = tempDir("only-expected");
    const actual = tempDir("only-actual");
    writeFixtureDump(expected, [
      { path: "/src/App.tsx", fileData: fixtureFileData() },
      { path: "/src/Other.tsx", fileData: { ...fixtureFileData(), path: "/src/Other.tsx" } },
    ]);
    const mutated = JSON.parse(JSON.stringify(fixtureFileData())) as {
      var: Record<string, { name: { name: string } }>;
    };
    mutated.var.v1!.name.name = "Renamed";
    writeFixtureDump(actual, [
      { path: "/src/App.tsx", fileData: mutated as never },
      { path: "/src/Other.tsx", fileData: { ...fixtureFileData(), path: "/src/Other.tsx" } },
    ]);

    expect(diffDumps(expected, actual, { only: ["/src/Other.tsx"] }).clean).toBe(
      true,
    );
    expect(diffDumps(expected, actual, { only: ["/src/App.tsx"] }).clean).toBe(
      false,
    );
  });

  it("reports missing and extra files as diffs", () => {
    const expected = tempDir("missing-expected");
    const actual = tempDir("missing-actual");
    writeFixtureDump(expected, [
      { path: "/src/App.tsx", fileData: fixtureFileData() },
      { path: "/src/Gone.tsx", fileData: fixtureFileData() },
    ]);
    writeFixtureDump(actual, [
      { path: "/src/App.tsx", fileData: fixtureFileData() },
      { path: "/src/New.tsx", fileData: fixtureFileData() },
    ]);
    const result = diffDumps(expected, actual);
    expect(result.clean).toBe(false);
    expect(result.summary.missing).toBe(1);
    expect(result.summary.extra).toBe(1);
    expect(result.summary.byCategory.file).toBe(2);
    expect(result.summary.filesCompared).toBe(1);
  });
});

describe("CLI integration on the simple fixture", () => {
  const sampleRoot = path.resolve(process.cwd(), "../sample-project/simple");
  const timeout = 120_000;

  function readTree(dir: string): Map<string, Buffer> {
    const files = new Map<string, Buffer>();
    const walk = (current: string) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const absolute = path.join(current, entry.name);
        if (entry.isDirectory()) {
          walk(absolute);
        } else {
          files.set(path.relative(dir, absolute), fs.readFileSync(absolute));
        }
      }
    };
    walk(dir);
    return files;
  }

  it(
    "dumps twice byte-identically and self-compares clean",
    async () => {
      const first = tempDir("cli-first");
      const second = tempDir("cli-second");
      expect(
        await runDumpCli([
          "--root",
          sampleRoot,
          "--out",
          first,
          "--threads",
          "1",
          "--output",
          "memory",
        ]),
      ).toBe(0);
      expect(
        await runDumpCli([
          "--root",
          sampleRoot,
          "--out",
          second,
          "--threads",
          "1",
          "--output",
          "memory",
        ]),
      ).toBe(0);

      const firstTree = readTree(first);
      const secondTree = readTree(second);
      expect([...firstTree.keys()].sort()).toEqual([...secondTree.keys()].sort());
      for (const [file, bytes] of firstTree) {
        expect(bytes.equals(secondTree.get(file)!), file).toBe(true);
      }
      expect(diffDumps(first, second).clean).toBe(true);
      expect(await runDiffCli(["--expected", first, "--actual", second])).toBe(0);
    },
    timeout,
  );

  it(
    "mutating one dump makes golden-diff exit 1 with the expected pointers",
    async () => {
      const expected = tempDir("cli-mutate-expected");
      const actual = tempDir("cli-mutate-actual");
      expect(
        await runDumpCli([
          "--root",
          sampleRoot,
          "--out",
          expected,
          "--threads",
          "1",
          "--output",
          "memory",
        ]),
      ).toBe(0);
      expect(
        await runDumpCli([
          "--root",
          sampleRoot,
          "--out",
          actual,
          "--threads",
          "1",
          "--output",
          "memory",
        ]),
      ).toBe(0);

      const manifest = readManifest(actual);
      const entry = manifest.files.find((file) => file.path === "/src/App.tsx");
      expect(entry).toBeDefined();
      const dump = JSON.parse(
        fs.readFileSync(path.join(actual, entry!.dump), "utf8"),
      ) as {
        fileData: {
          var: Record<
            string,
            {
              name: { name: string };
              children?: Record<string, { tag: string }>;
            }
          >;
          relations: { line: number }[];
        };
      };
      const varEntry = Object.values(dump.fileData.var).find(
        (value) => value.children && Object.keys(value.children).length > 0,
      );
      expect(varEntry).toBeDefined();
      varEntry!.name.name = "MutatedName";
      const child = Object.values(varEntry!.children!)[0]!;
      child.tag = "MutatedTag";
      dump.fileData.relations[0]!.line = 999_999;

      const rewritten = writeDumpFile(actual, entry!.path, dump as never);
      manifest.files[manifest.files.indexOf(entry!)] = rewritten;
      writeManifest(actual, manifest);

      const result = diffDumps(expected, actual);
      expect(result.clean).toBe(false);
      const pointers = result.fileDiffs[0]!.changes.map((change) => change.pointer);
      expect(pointers).toContain("/relations/0/line");
      expect(
        pointers.some((pointer) =>
          /^\/var\/[^/]+\/children\/[^/]+\/tag$/.test(pointer),
        ),
      ).toBe(true);
      expect(
        pointers.some((pointer) =>
          /^\/var\/[^/]+\/name\/name$/.test(pointer),
        ),
      ).toBe(true);
      expect(await runDiffCli(["--expected", expected, "--actual", actual])).toBe(
        1,
      );
    },
    timeout,
  );

  it(
    "honours --only and --limit in the dump CLI",
    async () => {
      const out = tempDir("cli-filter");
      expect(
        await runDumpCli([
          "--root",
          sampleRoot,
          "--out",
          out,
          "--threads",
          "1",
          "--output",
          "memory",
          "--only",
          "/src/App.tsx",
          "--limit",
          "1",
        ]),
      ).toBe(0);
      const manifest = readManifest(out);
      expect(manifest.run.filesWritten).toBe(1);
      expect(manifest.run.filesAnalysed).toBeGreaterThan(1);
      expect(manifest.files).toHaveLength(1);
      expect(manifest.files[0]!.path).toBe("/src/App.tsx");
    },
    timeout,
  );

  it(
    "sqlite-mode dumps match memory-mode dumps for a single package",
    async () => {
      const memory = tempDir("cli-memory");
      const sqlite = tempDir("cli-sqlite");
      expect(
        await runDumpCli([
          "--root",
          sampleRoot,
          "--out",
          memory,
          "--threads",
          "1",
          "--output",
          "memory",
        ]),
      ).toBe(0);
      expect(
        await runDumpCli([
          "--root",
          sampleRoot,
          "--out",
          sqlite,
          "--threads",
          "1",
          "--output",
          "sqlite",
        ]),
      ).toBe(0);
      expect(diffDumps(memory, sqlite).clean).toBe(true);
    },
    timeout,
  );
});
