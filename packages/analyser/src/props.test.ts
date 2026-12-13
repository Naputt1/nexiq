import { describe, it, expect, beforeEach, afterEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { analyzeProject } from "./lib.ts";
import { SqliteDB } from "./db/sqlite.ts";
import { decodeRowPayload } from "@nexiq/shared/db";

type PropRow = { id: string; name: string; kind: string; data_json: string };
type RelationRow = {
  from_id: string;
  to_id: string;
  kind: string;
  data_json: string;
};

describe("prop access extraction", () => {
  let tmpDir: string;
  let projectDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-props-"));
    projectDir = path.join(tmpDir, "project");
    dbPath = path.join(tmpDir, "props.sqlite");
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "package.json"),
      JSON.stringify({ name: "props", version: "1.0.0" }),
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

  function componentId(db: SqliteDB, name: string): string {
    const row = db.db
      .prepare("SELECT id FROM entities WHERE name = ? AND kind = 'component'")
      .get(name) as { id: string } | undefined;
    expect(row?.id).toBeTruthy();
    return db.demapId(row!.id) as string;
  }

  function propRows(db: SqliteDB, component: string): PropRow[] {
    return (
      db.db
        .prepare(
          `SELECT e.* FROM entities e
           JOIN scopes s ON s.id = e.scope_id
          WHERE e.kind = 'prop' AND s.entity_id = (SELECT n FROM id_map WHERE txt = ?)
          ORDER BY e.name`,
        )
        .all(component) as PropRow[]
    ).map((row) => db.demapRowIds(row, ["id", "scope_id"]));
  }

  it("records destructured function component params as prop entities", async () => {
    write(
      "src/Article.tsx",
      `
        export function ArticleView({ article, title = "Untitled" }: {
          article: string;
          title?: string;
        }) {
          return <div>{article}{title}</div>;
        }
      `,
    );

    const db = await analyze();
    const component = componentId(db, "ArticleView");
    const props = propRows(db, component);
    expect(props.map((p) => p.name)).toEqual(["article", "title"]);
    expect(props.every((p) => p.id.startsWith(`${component}:prop:`))).toBe(
      true,
    );
    db.close();
  });

  it("records this.props accesses as deduped prop entities with usage reads", async () => {
    write(
      "src/ClassProps.tsx",
      `
        import React from "react";

        export class Tagged extends React.Component<{
          tags: string[];
          title: string;
        }> {
          render() {
            return (
              <div>
                <span>{this.props.tags.join(",")}</span>
                <span>{this.props.tags.length}</span>
                <h1>{this.props.title}</h1>
              </div>
            );
          }
        }
      `,
    );

    const db = await analyze();
    const component = componentId(db, "Tagged");
    const props = propRows(db, component);
    expect(props.map((p) => p.name)).toEqual(["tags", "title"]);

    const tagsProp = props.find((p) => p.name === "tags")!;
    const relations = db.db
      .prepare(
        "SELECT mf.txt AS from_id, mt.txt AS to_id, r.kind, r.data_json FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id WHERE r.kind = 'usage-read' AND mf.txt = ?",
      )
      .all(tagsProp.id) as RelationRow[];
    expect(relations.length).toBeGreaterThan(0);
    expect(relations.every((r) => r.to_id === component)).toBe(true);

    const labels = relations.map(
      (r) => (JSON.parse(decodeRowPayload(r.data_json)) as { displayLabel?: string }).displayLabel,
    );
    expect(labels).toContain("tags");

    db.close();
  });

  it("records props destructured from this.props", async () => {
    write(
      "src/DestructuredClass.tsx",
      `
        import React from "react";

        export class Panel extends React.Component<{
          title: string;
          meta: { author: string };
        }> {
          render() {
            const { title, meta: { author } } = this.props;
            return <div>{title}{author}</div>;
          }
        }
      `,
    );

    const db = await analyze();
    const component = componentId(db, "Panel");
    const props = propRows(db, component);
    expect(props.map((p) => p.name)).toEqual(
      expect.arrayContaining(["title", "meta"]),
    );

    const titleProp = props.find((p) => p.name === "title")!;
    const read = db.db
      .prepare(
        "SELECT r.file_id, mf.txt AS from_id, mt.txt AS to_id, r.kind, r.line, r.column, r.data_json FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id WHERE r.kind = 'usage-read' AND mf.txt = ?",
      )
      .get(titleProp.id) as RelationRow | undefined;
    expect(read?.to_id).toBe(component);

    db.close();
  });

  it("records optional props member accesses on named props parameters", async () => {
    write(
      "src/OptionalProps.tsx",
      `
        export function Profile(props: {
          user?: { name?: string };
        }) {
          return <div>{props.user?.name}</div>;
        }
      `,
    );

    const db = await analyze();
    const component = componentId(db, "Profile");
    const props = propRows(db, component);
    const userProp = props.find((p) => p.name === "user");
    expect(userProp).toBeDefined();

    const relation = db.db
      .prepare(
        "SELECT r.file_id, mf.txt AS from_id, mt.txt AS to_id, r.kind, r.line, r.column, r.data_json FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id WHERE r.kind = 'usage-read' AND mf.txt = ?",
      )
      .get(userProp!.id) as RelationRow | undefined;
    expect(relation?.to_id).toBe(component);
    const data = JSON.parse(decodeRowPayload(relation!.data_json)) as {
      accessPath?: string[];
      isOptional?: boolean;
      displayLabel?: string;
    };
    expect(data.displayLabel).toBe("user");
    expect(data.accessPath).toEqual(["user", "name"]);
    expect(data.isOptional).toBe(true);

    db.close();
  });
});
