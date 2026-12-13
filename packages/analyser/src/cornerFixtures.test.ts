import { describe, it, expect, beforeEach, afterEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import Database from "better-sqlite3";
import { analyzeProject } from "./lib.ts";
import { SqliteDB } from "./db/sqlite.ts";
import { decodeRowPayload } from "@nexiq/shared/db";

type EntityRow = { id: string; kind: string; name: string };
type RenderRow = {
  id: string;
  parent_entity_id: string;
  parent_render_id: string | null;
  render_index: number;
  tag: string;
  kind: string;
  data_json: string;
};
type RelationRow = {
  from_id: string;
  to_id: string;
  kind: string;
  line: number;
  data_json: string;
};
type ExportRow = {
  id: string;
  entity_id: string | null;
  name: string;
  is_default: number;
};
type Dep = {
  name?: string;
  value?: { type?: string; refType?: string; name?: string };
  valueId?: string;
  valuePath?: string[];
};

/**
 * Corner fixtures for the niche defects found by the benchmarks. Each case is
 * a minimal temp project; when a behaviour is currently wrong the assertion
 * records today's output next to a `KNOWN GAP` comment so the eventual fix has
 * to flip it explicitly.
 */
describe("analyser corner fixtures", () => {
  let tmpDir: string;
  let projectDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-corner-"));
    projectDir = path.join(tmpDir, "project");
    dbPath = path.join(tmpDir, "graph.sqlite");
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "package.json"),
      JSON.stringify({ name: "corner-fixtures", version: "1.0.0" }),
    );
  });

  afterEach(() => {
    try {
      if (fs.existsSync(tmpDir)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  });

  function write(relative: string, code: string): void {
    const filePath = path.join(projectDir, relative);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, code);
  }

  async function analyze(): Promise<SqliteDB> {
    await analyzeProject(projectDir, {
      monorepo: false,
      sqlitePath: dbPath,
      fileWorkerThreads: 1,
    });
    return new SqliteDB(dbPath, { readonly: true });
  }


  function componentEntity(db: SqliteDB, name: string): EntityRow {
    const row = db.db
      .prepare(
        "SELECT id, kind, name FROM entities WHERE name = ? AND kind = 'component'",
      )
      .get(name) as EntityRow | undefined;
    expect(row?.id, `component entity ${name}`).toBeTruthy();
    return db.demapRowIds(row!, ["id"]);
  }

  function renderRows(db: SqliteDB, tag: string): RenderRow[] {
    return (
      db.db
        .prepare("SELECT * FROM renders WHERE tag = ? ORDER BY line, column")
        .all(tag) as RenderRow[]
    ).map((row) =>
      db.demapRowIds(row, [
        "id",
        "parent_entity_id",
        "parent_render_id",
        "symbol_id",
      ]),
    );
  }

  function renderEdge(
    db: SqliteDB,
    childId: string,
    parentId: string,
  ): RelationRow | undefined {
    return db.db
      .prepare(
        "SELECT r.file_id, mf.txt AS from_id, mt.txt AS to_id, r.kind, r.line, r.column, r.data_json FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id WHERE r.kind = 'render' AND mf.txt = ? AND mt.txt = ?",
      )
      .get(childId, parentId) as RelationRow | undefined;
  }

  function deps(row: RenderRow): Dep[] {
    return (
      JSON.parse(decodeRowPayload(row.data_json)) as { dependencies?: Dep[] }
    ).dependencies ?? [];
  }

  function renderSrcId(row: RenderRow): string | undefined {
    return (JSON.parse(decodeRowPayload(row.data_json)) as { srcId?: string }).srcId;
  }

  function propId(db: SqliteDB, component: string, prop: string): string {
    const row = db.db
      .prepare(
        `SELECT e.id FROM entities e
           JOIN scopes s ON s.id = e.scope_id
          WHERE e.kind = 'prop' AND e.name = ?
            AND s.entity_id = (SELECT id FROM entities WHERE name = ?)`,
      )
      .get(prop, component) as { id: string } | undefined;
    expect(row?.id, `prop ${component}.${prop}`).toBeTruthy();
    return db.demapId(row!.id) as string;
  }

  it("1. FC renders FC (baseline)", async () => {
    write(
      "src/Baseline.tsx",
      `
        export function Child() {
          return <span>child</span>;
        }

        export function Parent() {
          return <Child />;
        }
      `,
    );

    const db = await analyze();
    const parent = componentEntity(db, "Parent");
    const child = componentEntity(db, "Child");
    const rows = renderRows(db, "Child");

    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).not.toBe(child.id);
    expect(renderSrcId(rows[0]!)).toBe(child.id);
    expect(rows[0]!.parent_entity_id).toBe(parent.id);
    expect(renderEdge(db, child.id, parent.id)).toBeDefined();
    db.close();
  });

  it("2. class component renders a function component", async () => {
    write(
      "src/ClassParent.tsx",
      `
        import React from "react";

        export function FunctionChild() {
          return <span />;
        }

        export class ClassParent extends React.Component {
          render() {
            return <FunctionChild />;
          }
        }
      `,
    );

    const db = await analyze();
    const parent = componentEntity(db, "ClassParent");
    const child = componentEntity(db, "FunctionChild");
    const rows = renderRows(db, "FunctionChild");

    expect(rows).toHaveLength(1);
    expect(rows[0]!.parent_entity_id).toBe(parent.id);
    expect(renderEdge(db, child.id, parent.id)).toBeDefined();
    db.close();
  });

  it("3. function component renders a class component", async () => {
    write(
      "src/FunctionParent.tsx",
      `
        import React from "react";

        export class ClassChild extends React.Component {
          render() {
            return <span />;
          }
        }

        export function FunctionParent() {
          return <ClassChild />;
        }
      `,
    );

    const db = await analyze();
    const parent = componentEntity(db, "FunctionParent");
    const child = componentEntity(db, "ClassChild");
    const rows = renderRows(db, "ClassChild");

    expect(rows).toHaveLength(1);
    expect(rows[0]!.parent_entity_id).toBe(parent.id);
    expect(renderEdge(db, child.id, parent.id)).toBeDefined();
    db.close();
  });

  it("4. export default connect(...)(X) is rendered by a consumer", async () => {
    write(
      "src/Connected.tsx",
      `
        export function Connected() {
          return <div />;
        }

        export default connect()(Connected);
      `,
    );
    write(
      "src/Consumer.tsx",
      `
        import Connected from "./Connected";

        export function Consumer() {
          return <Connected />;
        }
      `,
    );

    const db = await analyze();
    const connected = componentEntity(db, "Connected");
    const consumer = componentEntity(db, "Consumer");
    const exported = db.db
      .prepare(
        `SELECT e.* FROM exports e
           JOIN scopes s ON s.id = e.scope_id
           JOIN files f ON f.id = s.file_id
          WHERE f.path LIKE '%Connected.tsx' AND e.is_default = 1`,
      )
      .get() as ExportRow | undefined;
    if (exported) Object.assign(exported, db.demapRowIds(exported, ["id", "scope_id", "symbol_id", "entity_id"]));

    expect(exported?.id).toBe(connected.id);
    expect(exported?.entity_id).toBe(connected.id);
    expect(renderRows(db, "Connected")[0]!.parent_entity_id).toBe(
      consumer.id,
    );
    expect(renderEdge(db, connected.id, consumer.id)).toBeDefined();
    db.close();
  });

  it("5. memo(forwardRef(X)) default export is rendered by a consumer", async () => {
    write(
      "src/Wrapped.tsx",
      `
        export function Inner() {
          return <div />;
        }

        export default memo(forwardRef(Inner));
      `,
    );
    write(
      "src/WrapperConsumer.tsx",
      `
        import Wrapped from "./Wrapped";

        export function WrapperConsumer() {
          return <Wrapped />;
        }
      `,
    );

    const db = await analyze();
    const inner = componentEntity(db, "Inner");
    const consumer = componentEntity(db, "WrapperConsumer");
    const exported = db.db
      .prepare(
        `SELECT e.* FROM exports e
           JOIN scopes s ON s.id = e.scope_id
           JOIN files f ON f.id = s.file_id
          WHERE f.path LIKE '%Wrapped.tsx' AND e.is_default = 1`,
      )
      .get() as ExportRow | undefined;
    if (exported) Object.assign(exported, db.demapRowIds(exported, ["id", "scope_id", "symbol_id", "entity_id"]));

    expect(exported?.id).toBe(inner.id);
    expect(exported?.entity_id).toBe(inner.id);
    expect(renderEdge(db, inner.id, consumer.id)).toBeDefined();
    db.close();
  });

  it("6. export {X} from './x' resolves through a barrel", async () => {
    write(
      "src/real.tsx",
      `export function Real() { return <div />; }`,
    );
    write("src/barrel.ts", `export { Real } from "./real";`);
    write(
      "src/BarrelConsumer.tsx",
      `
        import { Real } from "./barrel";

        export function BarrelConsumer() {
          return <Real />;
        }
      `,
    );

    const db = await analyze();
    const real = componentEntity(db, "Real");
    const consumer = componentEntity(db, "BarrelConsumer");
    const exported = db.db
      .prepare(
        `SELECT e.* FROM exports e
           JOIN scopes s ON s.id = e.scope_id
           JOIN files f ON f.id = s.file_id
          WHERE f.path LIKE '%barrel.ts' AND e.name = 'Real'`,
      )
      .get() as ExportRow | undefined;
    if (exported) Object.assign(exported, db.demapRowIds(exported, ["id", "scope_id", "symbol_id", "entity_id"]));

    expect(exported?.entity_id).toBe(real.id);
    expect(renderEdge(db, real.id, consumer.id)).toBeDefined();
    db.close();
  });

  it("7. export {default} from './x' resolves through a barrel", async () => {
    write(
      "src/real.tsx",
      `
        export default function DefaultThing() {
          return <div />;
        }
      `,
    );
    write("src/barrel.ts", `export { default } from "./real";`);
    write(
      "src/DefaultConsumer.tsx",
      `
        import DefaultThing from "./barrel";

        export function DefaultConsumer() {
          return <DefaultThing />;
        }
      `,
    );

    const db = await analyze();
    const thing = componentEntity(db, "DefaultThing");
    const consumer = componentEntity(db, "DefaultConsumer");
    const exported = db.db
      .prepare(
        `SELECT e.* FROM exports e
           JOIN scopes s ON s.id = e.scope_id
           JOIN files f ON f.id = s.file_id
          WHERE f.path LIKE '%barrel.ts' AND e.is_default = 1`,
      )
      .get() as ExportRow | undefined;
    if (exported) Object.assign(exported, db.demapRowIds(exported, ["id", "scope_id", "symbol_id", "entity_id"]));

    expect(exported?.entity_id).toBe(thing.id);
    expect(renderEdge(db, thing.id, consumer.id)).toBeDefined();
    db.close();
  });

  it("8. export default ImportedName resolves to the imported entity", async () => {
    write(
      "src/real.tsx",
      `export function ImportedName() { return <div />; }`,
    );
    write(
      "src/README.tsx",
      `
        import { ImportedName } from "./real";
        export default ImportedName;
      `,
    );
    write(
      "src/RenamedConsumer.tsx",
      `
        import Renamed from "./README";

        export function RenamedConsumer() {
          return <Renamed />;
        }
      `,
    );

    const db = await analyze();
    const imported = componentEntity(db, "ImportedName");
    const consumer = componentEntity(db, "RenamedConsumer");
    const exported = db.db
      .prepare(
        `SELECT e.* FROM exports e
           JOIN scopes s ON s.id = e.scope_id
           JOIN files f ON f.id = s.file_id
          WHERE f.path LIKE '%README.tsx' AND e.is_default = 1`,
      )
      .get() as ExportRow | undefined;
    if (exported) Object.assign(exported, db.demapRowIds(exported, ["id", "scope_id", "symbol_id", "entity_id"]));

    expect(exported?.entity_id).toBe(imported.id);
    expect(renderEdge(db, imported.id, consumer.id)).toBeDefined();
    db.close();
  });

  it("9. two-hop barrel chain resolves to the real component", async () => {
    write(
      "src/real.tsx",
      `export function Deep() { return <div />; }`,
    );
    write("src/b.ts", `export { Deep } from "./real";`);
    write("src/a.ts", `export { Deep } from "./b";`);
    write(
      "src/ChainConsumer.tsx",
      `
        import { Deep } from "./a";

        export function ChainConsumer() {
          return <Deep />;
        }
      `,
    );

    const db = await analyze();
    const deep = componentEntity(db, "Deep");
    const consumer = componentEntity(db, "ChainConsumer");
    const exported = db.db
      .prepare(
        `SELECT e.* FROM exports e
           JOIN scopes s ON s.id = e.scope_id
           JOIN files f ON f.id = s.file_id
          WHERE f.path LIKE '%/a.ts' AND e.name = 'Deep'`,
      )
      .get() as ExportRow | undefined;
    if (exported) Object.assign(exported, db.demapRowIds(exported, ["id", "scope_id", "symbol_id", "entity_id"]));

    expect(exported?.entity_id).toBe(deep.id);
    expect(renderEdge(db, deep.id, consumer.id)).toBeDefined();
    db.close();
  });

  it("10. tsconfig paths alias @app/* -> src/components/* with a nested path", async () => {
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "@app/*": ["src/components/*"] },
        },
      }),
    );
    write(
      "src/components/widgets/Button.tsx",
      `export function Button() { return <button />; }`,
    );
    write(
      "src/AliasConsumer.tsx",
      `
        import { Button } from "@app/widgets/Button";

        export function AliasConsumer() {
          return <Button />;
        }
      `,
    );

    const db = await analyze();
    const button = componentEntity(db, "Button");
    const consumer = componentEntity(db, "AliasConsumer");

    expect(renderEdge(db, button.id, consumer.id)).toBeDefined();
    db.close();
  });

  it("11. .map callback child links back to the iterated prop", async () => {
    write(
      "src/MapChild.tsx",
      `
        export function ArticlePreview({ article }: { article: string }) {
          return <div>{article}</div>;
        }

        export function ArticleList({ articles }: { articles: string[] }) {
          return (
            <div>
              {articles.map((article) => (
                <ArticlePreview article={article} />
              ))}
            </div>
          );
        }
      `,
    );

    const db = await analyze();
    const articlesProp = propId(db, "ArticleList", "articles");
    const render = renderRows(db, "ArticlePreview")[0]!;
    const dep = deps(render).find((item) => item.name === "article");

    expect(dep?.valueId).toBe(articlesProp);
    expect(dep?.valuePath).toEqual(["articles"]);
    db.close();
  });

  it("12. optional chaining plus destructured props produces prop entities and reads", async () => {
    write(
      "src/OptionalDestructured.tsx",
      `
        export function Profile({ user, meta }: {
          user?: { name?: string };
          meta: { author: string };
        }) {
          return <div>{user?.name}{meta.author}</div>;
        }

        export function OptionalProps(props: {
          user?: { name?: string };
        }) {
          return <div>{props.user?.name}</div>;
        }
      `,
    );

    const db = await analyze();
    const profile = componentEntity(db, "Profile");
    const userProp = propId(db, "Profile", "user");
    propId(db, "Profile", "meta");

    // Destructuring creates the prop entities, and member reads through the
    // destructured local still resolve to the prop.
    const profileReads = db.db
      .prepare(
        "SELECT r.file_id, mf.txt AS from_id, mt.txt AS to_id, r.kind, r.line, r.column, r.data_json FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id WHERE r.kind = 'usage-read' AND mf.txt = ?",
      )
      .all(userProp) as RelationRow[];
    expect(
      profileReads.every((relation) => relation.to_id === profile.id),
    ).toBe(true);
    const profileData = profileReads.map((relation) =>
      JSON.parse(decodeRowPayload(relation.data_json)) as {
        accessPath?: string[];
        isOptional?: boolean;
        displayLabel?: string;
      },
    );
    expect(
      profileData.some(
        (data) =>
          data.displayLabel === "user" &&
          JSON.stringify(data.accessPath) === JSON.stringify(["user", "name"]) &&
          data.isOptional === true,
      ),
    ).toBe(true);

    const optionalProps = componentEntity(db, "OptionalProps");
    const optionalUser = propId(db, "OptionalProps", "user");
    const read = db.db
      .prepare(
        "SELECT r.file_id, mf.txt AS from_id, mt.txt AS to_id, r.kind, r.line, r.column, r.data_json FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id WHERE r.kind = 'usage-read' AND mf.txt = ?",
      )
      .get(optionalUser) as RelationRow | undefined;
    expect(read?.to_id).toBe(optionalProps.id);

    const data = JSON.parse(decodeRowPayload(read!.data_json)) as {
      accessPath?: string[];
      isOptional?: boolean;
      displayLabel?: string;
    };
    expect(data.displayLabel).toBe("user");
    expect(data.accessPath).toEqual(["user", "name"]);
    expect(data.isOptional).toBe(true);
    db.close();
  });

  it("13. module-level imported call records a usage-call row", async () => {
    write(
      "src/HocCall.tsx",
      [
        'import { connect } from "react-redux";',
        "",
        "function Comp() {",
        "  return <div />;",
        "}",
        "",
        "export default connect()(Comp);",
      ].join("\n"),
    );

    const db = await analyze();
    const relation = db.db
      .prepare(
        "SELECT r.file_id, mf.txt AS from_id, mt.txt AS to_id, r.kind, r.line, r.column, r.data_json FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id WHERE r.kind = 'usage-call' AND r.label = 'connect'",
      )
      .get() as RelationRow | undefined;

    expect(relation).toBeDefined();
    expect(relation!.to_id).toBe("symbol:import:/src/HocCall.tsx:connect");
    expect(relation!.line).toBe(7);
    // v15 keeps `filePath`/`line`/`column` in the row columns instead of
    // repeating them in the occurrence JSON; loadFileResults replays them.
    const stored = JSON.parse(decodeRowPayload(relation!.data_json)) as Record<string, unknown>;
    expect(stored).toMatchObject({
      displayLabel: "connect",
      ownerKind: "module",
    });
    expect(stored).not.toHaveProperty("filePath");
    expect(stored).not.toHaveProperty("line");
    expect(stored).not.toHaveProperty("column");
    db.close();
  });

  it("14. HOC-wrapped component rendered through a package barrel", async () => {
    const packageDbDir = path.join(projectDir, ".nexiq", "packages");
    const centralDbPath = path.join(projectDir, ".nexiq", "workspace.sqlite");

    write(
      "package.json",
      JSON.stringify({
        name: "fixture-root",
        version: "1.0.0",
        private: true,
      }),
    );
    write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
    write(
      "packages/x/package.json",
      JSON.stringify({ name: "@fixture/x", version: "1.0.0" }),
    );
    write(
      "packages/x/src/components/GenericModal/GenericModal.tsx",
      `
        export function GenericModal() {
          return <div />;
        }

        export default connect()(GenericModal);
      `,
    );
    write(
      "packages/x/src/components/GenericModal/index.ts",
      `export { default } from "./GenericModal";`,
    );
    write(
      "packages/x/src/index.ts",
      `export { default as GenericModal } from "./components/GenericModal";`,
    );
    write(
      "packages/app/package.json",
      JSON.stringify({
        name: "@fixture/app",
        version: "1.0.0",
        dependencies: { "@fixture/x": "1.0.0" },
      }),
    );
    write(
      "packages/app/src/App.tsx",
      `
        import { GenericModal } from "@fixture/x";

        export function App() {
          return <GenericModal />;
        }
      `,
    );

    await analyzeProject(projectDir, {
      monorepo: true,
      packageDbDir,
      centralSqlitePath: centralDbPath,
      fileWorkerThreads: 1,
      packageConcurrency: 1,
    });

    const dbs: Database.Database[] = [];
    for (const entry of fs.readdirSync(packageDbDir)) {
      if (!entry.endsWith(".sqlite")) continue;
      dbs.push(new Database(path.join(packageDbDir, entry), { readonly: true }));
    }
    dbs.push(new Database(centralDbPath, { readonly: true }));

    const central = dbs[dbs.length - 1]!;

    try {
      const hasTable = (db: Database.Database, table: string): boolean =>
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
          )
          .get(table) !== undefined;
      const findEntity = (name: string): EntityRow | undefined => {
        for (const db of dbs) {
          if (!hasTable(db, "entities")) continue;
          const row = db
            .prepare(
              "SELECT id, kind, name FROM entities WHERE name = ? AND kind = 'component'",
            )
            .get(name) as EntityRow | undefined;
          if (row) {
            const idMap = new Map(
              (
                db
                  .prepare("SELECT n, txt FROM id_map")
                  .all() as { n: number; txt: string }[]
              ).map((r) => [r.n, r.txt]),
            );
            return {
              ...row,
              id: idMap.get(row.id as unknown as number) ?? row.id,
            };
          }
        }
        return undefined;
      };
      const findAppDb = (): Database.Database => {
        for (const db of dbs) {
          if (!hasTable(db, "entities")) continue;
          const row = db
            .prepare("SELECT id FROM entities WHERE name = 'App'")
            .get();
          if (row) return db;
        }
        throw new Error("App package database not found");
      };

      const modal = findEntity("GenericModal");
      const app = findEntity("App");
      expect(modal?.id).toBeTruthy();
      expect(app?.id).toBeTruthy();

      type ExportIndexRow = {
        export_name: string;
        export_id: string;
        is_default: number;
      };
      const packageExports = central
        .prepare(
          "SELECT export_name, export_id, is_default FROM package_export_index ORDER BY export_name",
        )
        .all() as ExportIndexRow[];
      expect(
        packageExports.find(
          (row) => row.export_name === "GenericModal" && row.is_default === 0,
        )?.export_id,
      ).toBe(modal!.id);
      expect(
        packageExports.find(
          (row) => row.export_name === "GenericModal" && row.is_default === 1,
        )?.export_id,
      ).toBe(modal!.id);

      // Cross-package renders are persisted in the consuming package before
      // workspace exports are resolved: the tag stays a dependency name, so
      // the direct render edge is not rewritten in the DB. Hierarchies recover
      // these parents through the usage-render-call relation + package export
      // index (the GenericModal fallback path in the server).
      const appDb = findAppDb();
      const render = appDb
        .prepare(
          "SELECT mf.txt AS id, r.file_id, mt.txt AS parent_entity_id, mp.txt AS parent_render_id, r.render_index, r.tag, ms.txt AS symbol_id, r.line, r.column, r.kind, r.data_json FROM renders r JOIN id_map mf ON mf.n = r.id JOIN id_map mt ON mt.n = r.parent_entity_id LEFT JOIN id_map mp ON mp.n = r.parent_render_id LEFT JOIN id_map ms ON ms.n = r.symbol_id WHERE r.tag = 'GenericModal'",
        )
        .get() as RenderRow | undefined;
      expect(render?.parent_entity_id).toBe(app!.id);
      expect(render?.tag).toBe("GenericModal");
      expect(render?.id).not.toBe("GenericModal");
      expect(renderSrcId(render!)).toBe("GenericModal");

      const usage = appDb
        .prepare(
          "SELECT r.file_id, mf.txt AS from_id, mt.txt AS to_id, r.kind, r.line, r.column, r.data_json FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id WHERE r.kind = 'usage-render-call' AND r.label = 'GenericModal'",
        )
        .get() as RelationRow | undefined;
      expect(usage).toBeDefined();

      const directEdge = appDb
        .prepare(
          "SELECT r.file_id, mf.txt AS from_id, mt.txt AS to_id, r.kind, r.line, r.column, r.data_json FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id WHERE r.kind = 'render' AND mf.txt = ? AND mt.txt = ?",
        )
        .get(modal!.id, app!.id);
      expect(directEdge).toBeUndefined();
    } finally {
      for (const db of dbs) db.close();
    }
  });

  it("15. function component returning JSX from switch cases is a component", async () => {
    write(
      "src/SwitchComponent.tsx",
      `
        export function File({ kind }: { kind: string }) {
          switch (kind) {
            case "image":
              return <img alt="image" />;
            default:
              return <span>fallback</span>;
          }
        }

        export function Parent() {
          return <File kind="image" />;
        }
      `,
    );

    const db = await analyze();
    const child = componentEntity(db, "File");
    const parent = componentEntity(db, "Parent");
    const rows = renderRows(db, "File");

    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).not.toBe(child.id);
    expect(renderSrcId(rows[0]!)).toBe(child.id);
    expect(rows[0]!.parent_entity_id).toBe(parent.id);
    expect(renderEdge(db, child.id, parent.id)).toBeDefined();
    db.close();
  });

  it("16. each render site gets a distinct renders row", async () => {
    write(
      "src/DoubleUse.tsx",
      `
        export function Twice() {
          return <div />;
        }

        export function Parent() {
          return (
            <div>
              <Twice />
              <Twice />
            </div>
          );
        }
      `,
    );

    const db = await analyze();
    const parent = componentEntity(db, "Parent");
    const child = componentEntity(db, "Twice");
    const rows = renderRows(db, "Twice");

    // Each site keeps its own row (keyed by the render-site instance id) and
    // its own render relation: relations are keyed per (from,to,kind,line,column),
    // so two sites in one file stay distinct instead of collapsing to one edge.
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);
    for (const row of rows) {
      expect(row.parent_entity_id).toBe(parent.id);
      expect(row.id).not.toBe(child.id);
      expect(renderSrcId(row)).toBe(child.id);
    }
    const edges = db.db
      .prepare(
        "SELECT r.file_id, mf.txt AS from_id, mt.txt AS to_id, r.kind, r.line, r.column, r.data_json FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id WHERE r.kind = 'render' AND mf.txt = ? AND mt.txt = ?",
      )
      .all(child.id, parent.id) as RelationRow[];
    expect(edges).toHaveLength(2);
    expect(new Set(edges.map((edge) => edge.line)).size).toBe(2);
    for (const edge of edges) {
      expect(edge.line).toBeGreaterThan(0);
    }
    db.close();
  });

  it("17. .filter/.sort chains link map callbacks to the source prop", async () => {
    write(
      "src/FilterSort.tsx",
      `
        export function FilteredRow({ item }: { item: string }) {
          return <div>{item}</div>;
        }

        export function SortedRow({ item }: { item: string }) {
          return <div>{item}</div>;
        }

        export function Filtered({ items }: { items: string[] }) {
          return (
            <div>
              {items.filter((item) => item.length > 0).map((entry) => (
                <FilteredRow item={entry} />
              ))}
            </div>
          );
        }

        export function Sorted({ rows }: { rows: string[] }) {
          return (
            <div>
              {rows.sort().map((entry) => (
                <SortedRow item={entry} />
              ))}
            </div>
          );
        }
      `,
    );

    const db = await analyze();
    const itemsId = propId(db, "Filtered", "items");
    const rowsId = propId(db, "Sorted", "rows");

    const filtered = renderRows(db, "FilteredRow");
    expect(filtered).toHaveLength(1);
    const filteredDep = deps(filtered[0]!).find((item) => item.name === "item");
    expect(filteredDep).toBeDefined();
    expect(filteredDep!.value).toEqual({
      type: "ref",
      refType: "named",
      name: "entry",
    });
    expect(filteredDep!.valueId).toBe(itemsId);
    expect(filteredDep!.valuePath).toEqual(["items"]);

    const sorted = renderRows(db, "SortedRow");
    expect(sorted).toHaveLength(1);
    const sortedDep = deps(sorted[0]!).find((item) => item.name === "item");
    expect(sortedDep).toBeDefined();
    expect(sortedDep!.valueId).toBe(rowsId);
    expect(sortedDep!.valuePath).toEqual(["rows"]);
    db.close();
  });

  it("18. chained filter/sort/map walks back to the source prop", async () => {
    write(
      "src/Chained.tsx",
      `
        export function ChainedRow({ value }: { value: string }) {
          return <div>{value}</div>;
        }

        export function Chained(props: { items: string[] }) {
          return (
            <div>
              {props.items
                .filter((item) => item.length > 0)
                .sort()
                .map((entry) => (
                  <ChainedRow value={entry} />
                ))}
            </div>
          );
        }
      `,
    );

    const db = await analyze();
    const itemsId = propId(db, "Chained", "items");
    const row = renderRows(db, "ChainedRow")[0]!;
    const dep = deps(row).find((item) => item.name === "value");

    expect(dep).toBeDefined();
    expect(dep!.valueId).toBe(itemsId);
    expect(dep!.valuePath).toEqual(["items"]);
    db.close();
  });

  it("19. object-pattern .map callbacks are bound to entries", async () => {
    write(
      "src/ObjectPatternMap.tsx",
      `
        export function Item({ id }: { id: string }) {
          return <div>{id}</div>;
        }

        export function Items({ items }: { items: Array<{ id: string }> }) {
          return (
            <div>
              {items.map(({ id }) => (
                <Item id={id} />
              ))}
            </div>
          );
        }
      `,
    );

    const db = await analyze();
    const itemsProp = propId(db, "Items", "items");
    const row = renderRows(db, "Item")[0]!;
    const dep = deps(row).find((item) => item.name === "id");

    // `id` is the destructured `id` field of each `items` entry.
    expect(itemsProp).toBeTruthy();
    expect(dep).toBeDefined();
    expect(dep!.value).toEqual({
      type: "ref",
      refType: "named",
      name: "id",
    });
    expect(dep!.valueId).toBe(itemsProp);
    expect(dep!.valuePath).toEqual(["items", "id"]);
    db.close();
  });

  it("20. arrow-function components are entities and render like declarations", async () => {
    write(
      "src/ArrowComponents.tsx",
      `
        import React, { forwardRef, memo } from "react";
        import { createPortal } from "react-dom";

        export const Direct = (props: { children?: React.ReactNode }) => (
          <div>{props.children}</div>
        );

        export const Memoized = memo((props: { children?: React.ReactNode }) => (
          <span>{props.children}</span>
        ));

        export const ReactMemoized = React.memo(
          (props: { children?: React.ReactNode }) => <span>{props.children}</span>,
        );

        export const Forwarded = forwardRef(
          (props: { children?: React.ReactNode }, ref: React.Ref<HTMLDivElement>) => (
            <div ref={ref}>{props.children}</div>
          ),
        );

        export const Portalish = (props: {
          children?: React.ReactNode;
          mounted: boolean;
        }) => {
          if (!props.mounted) return null;
          return createPortal(props.children, document.body);
        };

        export function Consumer() {
          return (
            <div>
              <Direct />
              <Memoized />
              <ReactMemoized />
              <Forwarded />
              <Portalish mounted />
            </div>
          );
        }
      `,
    );

    const db = await analyze();
    const consumer = componentEntity(db, "Consumer");
    const names = [
      "Direct",
      "Memoized",
      "ReactMemoized",
      "Forwarded",
      "Portalish",
    ];

    for (const name of names) {
      const child = componentEntity(db, name);
      const rows = renderRows(db, name);
      expect(rows.length, `render rows for ${name}`).toBeGreaterThan(0);
      expect(
        rows.some((row) => row.parent_entity_id === consumer.id),
        `${name} renders inside Consumer`,
      ).toBe(true);
      expect(renderEdge(db, child.id, consumer.id), `${name} edge`).toBeDefined();
    }
    db.close();
  });
});
