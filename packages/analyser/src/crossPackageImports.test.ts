import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { analyzeProject } from "./index.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-cross-import-"));
  tempDirs.push(root);

  const write = (relativePath: string, content: string) => {
    const target = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  const writeJson = (relativePath: string, data: unknown) => {
    write(relativePath, JSON.stringify(data, null, 2));
  };

  writeJson("package.json", {
    name: "alias-root",
    private: true,
    workspaces: ["packages/*"],
  });
  writeJson("packages/client/package.json", {
    name: "@acme/client",
    version: "1.0.0",
  });
  write(
    "packages/client/src/shared.ts",
    "export const Shared = 1;\n",
  );
  write(
    "packages/client/src/index.ts",
    'export { Shared } from "./shared";\n',
  );

  write("src/util.ts", "export const helper = () => 1;\n");
  write(
    "src/App.ts",
    'import { Shared } from "@acme/client";\nimport { helper } from "@root/util";\nexport const value = Shared + helper();\n',
  );
  // A relative specifier that escapes the root package directory into a
  // sibling package, as opposed to the aliased import above.
  write(
    "src/Relative.ts",
    'import { Shared } from "../packages/client/src";\nexport const relative = Shared;\n',
  );
  // An absolute specifier with no file on disk: it must not become a
  // cross-package import merely because it is not a bare module name.
  write(
    "src/Missing.ts",
    'import { gone } from "/does/not/exist";\nexport const missing = gone;\n',
  );

  // An alias that points outside every workspace package: a real file, but no
  // workspace owner, so it is not a cross-package edge either.
  const externalDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "nexiq-cross-external-"),
  );
  tempDirs.push(externalDir);
  fs.writeFileSync(
    path.join(externalDir, "index.ts"),
    "export const external = 1;\n",
  );
  // The root maps the workspace package to its source directory, exactly like
  // the mattermost fixture maps `@mattermost/client` to `packages/client/src`.
  writeJson("tsconfig.json", {
    compilerOptions: {
      baseUrl: ".",
      paths: {
        "@acme/client": ["packages/client/src"],
        "@root/util": ["src/util"],
        "@outside": [path.relative(root, externalDir).split(path.sep).join("/")],
      },
    },
  });
  write(
    "src/Outside.ts",
    'import { external } from "@outside";\nexport const outside = external;\n',
  );

  return root;
}

interface RelationRow {
  from_id: string;
  to_id: string;
  kind: string;
  file_id: number | null;
  file_path: string | null;
}

function packageDb(dbDir: string, root: string, name: string) {
  const safe = path
    .resolve(root, "packages", name)
    .replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(dbDir, `${safe}.sqlite`);
}

function readImportRelations(dbPath: string): RelationRow[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .prepare(
        `SELECT mf.txt AS from_id, mt.txt AS to_id, r.kind, r.file_id, f.path AS file_path
         FROM relations r
         JOIN id_map mf ON mf.n = r.from_id
         JOIN id_map mt ON mt.n = r.to_id
         LEFT JOIN files f ON f.id = r.file_id
         WHERE r.kind = 'import'
         ORDER BY mt.txt`,
      )
      .all() as RelationRow[];
  } finally {
    db.close();
  }
}

function exportEntityId(dbPath: string, name: string): string {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db
      .prepare(
        "SELECT mf.txt AS entity_id FROM exports e JOIN id_map mf ON mf.n = e.entity_id WHERE e.name = ?",
      )
      .get(name) as { entity_id: string } | undefined;
    expect(row).toBeDefined();
    return row!.entity_id;
  } finally {
    db.close();
  }
}

describe("cross-package import relations", () => {
  it("persists tsconfig-aliased and relative cross-package imports", async () => {
    const root = makeWorkspace();
    const packageDbDir = path.join(root, ".cache", "packages");
    const centralSqlitePath = path.join(root, ".cache", "workspace.sqlite");

    const result = await analyzeProject(root, {
      monorepo: true,
      persist: true,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
      graphOutput: "memory",
      packageDbDir,
      centralSqlitePath,
    });

    const clientDb = packageDb(packageDbDir, root, "client");
    const sharedId = exportEntityId(clientDb, "Shared");

    // The root package DB is named after the workspace root path.
    const rootDbPath = path.join(
      packageDbDir,
      `${path.resolve(root).replace(/[^a-zA-Z0-9_-]/g, "_")}.sqlite`,
    );
    const rootRelations = readImportRelations(rootDbPath);
    expect(rootRelations).toHaveLength(2);
    expect(rootRelations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from_id: sharedId,
          to_id: "symbol:import:/src/App.ts:Shared",
          kind: "import",
          file_path: "/src/App.ts",
        }),
        expect.objectContaining({
          from_id: sharedId,
          to_id: "symbol:import:/src/Relative.ts:Shared",
          kind: "import",
          file_path: "/src/Relative.ts",
        }),
      ]),
    );
    for (const relation of rootRelations) {
      expect(relation.file_id).not.toBeNull();
    }

    // The merged graph keeps the same consumed -> consumer direction.
    const importEdges = (result.edges ?? []).filter(
      (edge) => edge.label === "import",
    );
    expect(importEdges).toHaveLength(2);
  });

  it("resolves a name re-exported through a star barrel", async () => {
    const root = makeWorkspace();
    const write = (relativePath: string, content: string) => {
      const target = path.join(root, relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };
    write(
      "packages/client/src/lib/source-control/types.ts",
      "export interface AuthStatus { kind: string }\n",
    );
    // The public subpath exposes the type only through a star type export, as
    // OpenChamber's `@openchamber/ui/lib/api/types` does for its whole
    // source-control surface.
    write(
      "packages/client/src/lib/api/types.ts",
      'export type * from "../source-control/types";\n',
    );
    write(
      "src/Barrel.tsx",
      'import type { AuthStatus } from "@acme/client/lib/api/types";\n\nexport const StatusBadge = (props: { status: AuthStatus }) => (\n  <div>{props.status.kind}</div>\n);\n',
    );

    const packageDbDir = path.join(root, ".cache", "packages");
    const centralSqlitePath = path.join(root, ".cache", "workspace.sqlite");
    const graph = await analyzeProject(root, {
      monorepo: true,
      persist: true,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
      graphOutput: "memory",
      packageDbDir,
      centralSqlitePath,
    });

    const clientDb = packageDb(packageDbDir, root, "client");
    const authStatusId = exportEntityId(clientDb, "AuthStatus");
    expect(authStatusId).toBeTruthy();
    // Before the fix the barrel's `export type *` was invisible to the merge:
    // the name looked undeclared, so an unresolved task and an error row were
    // both emitted (OpenChamber: 164 such imports).
    expect(
      graph.resolve.filter((task) => task.fileName === "/src/Barrel.tsx"),
    ).toEqual([]);

    const central = new Database(centralSqlitePath, { readonly: true });
    try {
      expect(
        central
          .prepare(
            "SELECT source_module FROM cross_package_resolve_errors WHERE file_path = ?",
          )
          .all("/src/Barrel.tsx"),
      ).toEqual([]);
    } finally {
      central.close();
    }
  });

  it("replaces and removes relations when imports change", async () => {
    const root = makeWorkspace();
    const packageDbDir = path.join(root, ".cache", "packages");
    const centralSqlitePath = path.join(root, ".cache", "workspace.sqlite");
    const options = {
      monorepo: true,
      persist: true,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
      graphOutput: "sqlite" as const,
      packageDbDir,
      centralSqlitePath,
    };

    await analyzeProject(root, options);
    await analyzeProject(root, options);

    const rootDbPath = path.join(
      packageDbDir,
      `${path.resolve(root).replace(/[^a-zA-Z0-9_-]/g, "_")}.sqlite`,
    );
    expect(readImportRelations(rootDbPath)).toHaveLength(2);

    fs.writeFileSync(
      path.join(root, "src", "App.ts"),
      'import { helper } from "@root/util";\nexport const value = helper();\n',
    );
    fs.writeFileSync(
      path.join(root, "src", "Relative.ts"),
      "export const relative = 1;\n",
    );
    await analyzeProject(root, options);
    expect(readImportRelations(rootDbPath)).toEqual([]);
  });

  it("resolves props types imported from another workspace package", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-cross-props-"));
    tempDirs.push(root);
    const write = (relativePath: string, content: string) => {
      const target = path.join(root, relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    };
    const writeJson = (relativePath: string, data: unknown) => {
      write(relativePath, JSON.stringify(data, null, 2));
    };

    writeJson("package.json", {
      name: "props-root",
      private: true,
      workspaces: ["packages/*"],
    });
    writeJson("packages/client/package.json", {
      name: "@acme/client",
      version: "1.0.0",
      main: "src/index.ts",
    });
    write(
      "packages/client/src/shared.ts",
      "export interface SharedProps { value: number }\nexport const Shared = 1;\n",
    );
    write("packages/client/src/index.ts", 'export * from "./shared";\n');
    writeJson("packages/app/package.json", {
      name: "@acme/app",
      version: "1.0.0",
      dependencies: { "@acme/client": "workspace:*" },
    });
    writeJson("packages/app/tsconfig.json", {
      compilerOptions: {
        baseUrl: ".",
        paths: { "@acme/client": ["../client/src"] },
      },
    });
    write(
      "packages/app/src/App.tsx",
      'import React from "react";\nimport type { SharedProps } from "@acme/client";\nexport const App: React.FC<{ props: SharedProps }> = ({ props }) => (\n  <div>{props.value}</div>\n);\n',
    );

    const packageDbDir = path.join(root, ".cache", "packages");
    const centralSqlitePath = path.join(root, ".cache", "workspace.sqlite");
    const graph = await analyzeProject(root, {
      monorepo: true,
      persist: true,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
      graphOutput: "memory",
      packageDbDir,
      centralSqlitePath,
    });

    expect(
      graph.resolve.filter(
        (task) =>
          task.type === "comPropsTsType" && task.fileName === "/src/App.tsx",
      ),
    ).toEqual([]);

    const appDb = new Database(packageDb(packageDbDir, root, "app"), {
      readonly: true,
    });
    try {
      expect(
        appDb
          .prepare(
            "SELECT id FROM resolve_errors WHERE relation_kind = 'comPropsTsType'",
          )
          .all(),
      ).toEqual([]);
    } finally {
      appDb.close();
    }
  });
});
