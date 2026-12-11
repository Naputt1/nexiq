import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ComponentDB } from "./componentDB.ts";
import { PackageJson } from "./packageJson.ts";
import { FileDB } from "./fileDB.ts";
import { TsConfigManager } from "../tsconfig.ts";

// Issue #98: import resolution probed the filesystem with `existsSync`, which
// answers true for a differently-cased name on macOS APFS. These tests pin the
// resolver to the analysed file keys instead, so the answer is the same on
// case-sensitive and case-insensitive volumes.
describe("ComponentDB import target resolution", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-import-case-"));
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "import-case-test" }),
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function write(relativePath: string, content = "export const value = 1;\n") {
    const fullPath = path.join(tmpDir, relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
  }

  function makeDB(
    knownFilePaths: string[] | undefined,
    options: { allowTsExtensions?: boolean } = {},
  ): ComponentDB {
    let tsConfigManager: TsConfigManager | undefined;
    if (options.allowTsExtensions) {
      // Same shape the worker receives: project paths, not filesystem reads.
      tsConfigManager = TsConfigManager.fromJSON({ "/src": true });
    }
    return new ComponentDB({
      packageJson: new PackageJson(tmpDir),
      viteAliases: {},
      dir: tmpDir,
      sqlite: undefined,
      tsConfigManager,
      knownFilePaths:
        knownFilePaths === undefined ? undefined : new Set(knownFilePaths),
    });
  }

  it("returns undefined for an import lookup on a file this DB does not hold", () => {
    // Issue #219: a resolve task can name a file owned by a nested workspace
    // package, which never enters this package's DB. The lookup must report
    // "no import here" instead of aborting the whole analysis.
    const db = new FileDB(tmpDir, new PackageJson(tmpDir));
    expect(db.getImport("/ui/src/hooks/useRouter.ts", "useRouter")).toBeUndefined();
  });

  it("maps a differently-cased probe to the analysed key", () => {
    write("src/Lazy.tsx");
    const db = makeDB(["/src/Lazy.tsx"]);

    expect(db.getImportFileName("./lazy", "/src/App.tsx")).toBe(
      "/src/Lazy.tsx",
    );
    expect(db.getImportFileName("./Lazy", "/src/App.tsx")).toBe(
      "/src/Lazy.tsx",
    );
  });

  it("prefers the same-case file when both case variants are analysed", () => {
    write("src/lazy.ts");
    write("src/Lazy.tsx");
    const db = makeDB(["/src/lazy.ts", "/src/Lazy.tsx"]);

    expect(db.getImportFileName("./lazy", "/src/App.tsx")).toBe("/src/lazy.ts");
    expect(db.getImportFileName("./Lazy", "/src/App.tsx")).toBe(
      "/src/Lazy.tsx",
    );
  });

  it("keeps the normal extension order for same-case keys", () => {
    write("src/prefer.ts");
    write("src/prefer.tsx");
    const db = makeDB(["/src/prefer.ts", "/src/prefer.tsx"]);

    expect(db.getImportFileName("./prefer", "/src/App.tsx")).toBe(
      "/src/prefer.tsx",
    );
  });

  it("resolves an explicit extension to the analysed key", () => {
    write("src/Lazy.tsx");
    const db = makeDB(["/src/Lazy.tsx"]);

    expect(db.getImportFileName("./Lazy.tsx", "/src/App.tsx")).toBe(
      "/src/Lazy.tsx",
    );
    // An existing file outside the analysed set keeps its raw path.
    write("src/Other.tsx");
    expect(db.getImportFileName("./Other.tsx", "/src/App.tsx")).toBe(
      "/src/Other.tsx",
    );
  });

  it("resolves a directory index to the analysed key", () => {
    write("src/components/index.tsx");
    const db = makeDB(["/src/components/index.tsx", "/src/widgets/index.tsx"]);

    expect(db.getImportFileName("./components", "/src/App.tsx")).toBe(
      "/src/components/index.tsx",
    );
    expect(db.getImportFileName("./Components", "/src/App.tsx")).toBe(
      "/src/components/index.tsx",
    );
    // Key known before any directory exists on disk.
    expect(db.getImportFileName("./widgets", "/src/App.tsx")).toBe(
      "/src/widgets/index.tsx",
    );
  });

  it("keeps the on-disk directory index for files outside the analysed set", () => {
    write("src/legacy/index.tsx");
    fs.mkdirSync(path.join(tmpDir, "src/empty-dir"), { recursive: true });
    const db = makeDB(["/src/Known.tsx"]);

    expect(db.getImportFileName("./legacy", "/src/App.tsx")).toBe(
      "/src/legacy/index.tsx",
    );
    // Same fallback when the stripped base (not the source) is the directory.
    expect(db.getImportFileName("./legacy.ts", "/src/App.tsx")).toBe(
      "/src/legacy/index.tsx",
    );
    // A directory without an index is left unresolved.
    expect(db.getImportFileName("./empty-dir", "/src/App.tsx")).toBe(
      "/src/empty-dir",
    );
    expect(db.getImportFileName("./empty-dir.ts", "/src/App.tsx")).toBe(
      "/src/empty-dir.ts",
    );
  });

  it("does not guess between analysed keys that differ only in case", () => {
    write("src/Modal.tsx");
    const db = makeDB(["/src/Modal.tsx", "/src/modal.tsx"]);

    // Without a unique case-insensitive match the raw source is kept rather
    // than pointing the relation at one of the two keys arbitrarily.
    expect(db.getImportFileName("./MODAL.tsx", "/src/App.tsx")).toBe(
      "/src/MODAL.tsx",
    );
  });

  it("falls back to on-disk probing without an analysed file list", () => {
    write("src/Mod.ts");
    const db = makeDB(undefined);

    expect(db.getImportFileName("./Mod", "/src/App.tsx")).toBe("/src/Mod.ts");
    expect(db.getImportFileName("./Mod.ts", "/src/App.tsx")).toBe("/src/Mod.ts");
    expect(db.getImportFileName("./missing", "/src/App.tsx")).toBe(
      "/src/missing",
    );
  });

  it("leaves bare package specifiers alone", () => {
    fs.writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({
        name: "import-case-test",
        dependencies: { react: "^18.0.0" },
      }),
    );
    const db = makeDB(["/src/Known.tsx"]);

    expect(db.getImportFileName("react", "/src/App.tsx")).toBe("react");
    expect(db.getImportFileName("react.ts", "/src/App.tsx")).toBe("react.ts");
  });

  it("keeps the on-disk probe for files outside the analysed set", () => {
    write("src/Other.tsx");
    const db = makeDB(["/src/Known.tsx"]);

    expect(db.getImportFileName("./Other", "/src/App.tsx")).toBe(
      "/src/Other.tsx",
    );
  });

  it("maps an allowImportingTsExtensions import to the analysed key", () => {
    // The file is not on disk, so the allowTs branch itself must confirm the
    // import against the analysed key (deterministic on every filesystem).
    const db = makeDB(["/src/Lazy.ts"], { allowTsExtensions: true });

    expect(db.getImportFileName("./lazy.ts", "/src/App.tsx")).toBe(
      "/src/Lazy.ts",
    );
    expect(db.getImportFileName("./missing.ts", "/src/App.tsx")).toBe(
      "/src/missing.ts",
    );
  });

  it("keeps a dotted file name instead of stripping it as an extension", () => {
    // `descriptor.fixture` is a file name, not a module extension; stripping
    // `.fixture` resolved the import to the unrelated `descriptor.ts`.
    write("src/descriptor.fixture.ts", "export const fixture = 1;\n");
    const db = makeDB(["/src/descriptor.fixture.ts"]);

    expect(db.getImportFileName("./descriptor.fixture", "/src/App.tsx")).toBe(
      "/src/descriptor.fixture.ts",
    );
  });
});
