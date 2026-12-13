import { describe, it, expect, beforeEach, afterEach } from "vitest";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { analyzeProject } from "./lib.ts";
import { SqliteDB } from "./db/sqlite.ts";

type EntityRow = { id: string; kind: string; name: string };
type RenderRow = {
  id: string;
  parent_entity_id: string;
  tag: string;
  data_json: string;
};
type RelationRow = { from_id: string; to_id: string; kind: string };
type ExportRow = {
  id: string;
  entity_id: string | null;
  name: string;
  is_default: number;
};

describe("render graph extraction", () => {
  let tmpDir: string;
  let projectDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-render-graph-"));
    projectDir = path.join(tmpDir, "project");
    dbPath = path.join(tmpDir, "graph.sqlite");
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "package.json"),
      JSON.stringify({ name: "render-graph", version: "1.0.0" }),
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

  it("persists render trees rooted at class components (function and class children)", async () => {
    write(
      "src/ClassTree.tsx",
      `
        import React from "react";

        export function FunctionChild() {
          return <div />;
        }

        export class ClassChild extends React.Component {
          render() {
            return <span />;
          }
        }

        export class Parent extends React.Component {
          render() {
            return (
              <div>
                <FunctionChild />
                <ClassChild />
              </div>
            );
          }
        }
      `,
    );

    const db = await analyze();
    const parent = db.db
      .prepare("SELECT id FROM entities WHERE name = 'Parent' AND kind = 'component'")
      .get() as { id: string } | undefined;
    if (parent) parent.id = db.demapId(parent.id) as string;
    const functionChild = db.db
      .prepare("SELECT id FROM entities WHERE name = 'FunctionChild'")
      .get() as { id: string } | undefined;
    if (functionChild) functionChild.id = db.demapId(functionChild.id) as string;
    const classChild = db.db
      .prepare("SELECT id FROM entities WHERE name = 'ClassChild'")
      .get() as { id: string } | undefined;
    if (classChild) classChild.id = db.demapId(classChild.id) as string;
    expect(parent?.id).toBeTruthy();
    expect(functionChild?.id).toBeTruthy();
    expect(classChild?.id).toBeTruthy();

    const renders = (db.db
      .prepare("SELECT * FROM renders")
      .all() as RenderRow[]).map((r) => db.demapRowIds(r, ["id", "parent_entity_id", "parent_render_id", "symbol_id"]));
    const tags = renders.map((r) => r.tag);
    expect(tags).toEqual(expect.arrayContaining(["FunctionChild", "ClassChild"]));

    for (const tag of ["FunctionChild", "ClassChild"]) {
      const row = renders.find((r) => r.tag === tag);
      expect(row?.parent_entity_id).toBe(parent!.id);
    }

    const relations = db.db
      .prepare("SELECT mf.txt AS from_id, mt.txt AS to_id, r.kind FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id WHERE r.kind = 'render'")
      .all() as RelationRow[];
    expect(relations).toEqual(
      expect.arrayContaining([
        { from_id: functionChild!.id, to_id: parent!.id, kind: "render" },
        { from_id: classChild!.id, to_id: parent!.id, kind: "render" },
      ]),
    );

    db.close();
  });

  it("links HOC default exports to the wrapped component entity", async () => {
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
      "src/Wrapped.tsx",
      `
        export function Inner() {
          return <div />;
        }

        export default memo(forwardRef(Inner));
      `,
    );
    write(
      "src/Consumer.tsx",
      `
        import Connected from "./Connected";
        import Wrapped from "./Wrapped";

        export function Consumer() {
          return (
            <div>
              <Connected />
              <Wrapped />
            </div>
          );
        }
      `,
    );

    const db = await analyze();
    const consumer = db.db
      .prepare("SELECT id FROM entities WHERE name = 'Consumer'")
      .get() as EntityRow | undefined;
    if (consumer) Object.assign(consumer, db.demapRowIds(consumer, ["id", "scope_id"]));
    expect(consumer?.id).toBeTruthy();

    for (const [fileName, componentName] of [
      ["Connected.tsx", "Connected"],
      ["Wrapped.tsx", "Inner"],
    ] as const) {
      const entity = db.db
        .prepare(
          "SELECT id FROM entities WHERE name = ? AND kind = 'component'",
        )
        .get(componentName) as EntityRow | undefined;
    if (entity) Object.assign(entity, db.demapRowIds(entity, ["id", "scope_id"]));
      expect(entity?.id).toBeTruthy();

      const exported = db.db
        .prepare(
          `SELECT e.* FROM exports e
             JOIN scopes s ON s.id = e.scope_id
             JOIN files f ON f.id = s.file_id
            WHERE f.path LIKE ? AND e.is_default = 1`,
        )
        .get(`%${fileName}`) as ExportRow | undefined;
      if (exported) Object.assign(exported, db.demapRowIds(exported, ["id", "scope_id", "symbol_id", "entity_id"]));

      expect(exported?.id).toBe(entity!.id);
      expect(exported?.entity_id).toBe(entity!.id);

      const viaEntity = db.db
        .prepare("SELECT id, kind FROM entities WHERE id = (SELECT n FROM id_map WHERE txt = ?)")
        .get(exported!.id) as EntityRow | undefined;
    if (viaEntity) Object.assign(viaEntity, db.demapRowIds(viaEntity, ["id", "scope_id"]));
      expect(viaEntity?.kind).toBe("component");

      const edge = db.db
        .prepare(
          "SELECT mf.txt AS from_id, mt.txt AS to_id FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id WHERE r.kind = 'render' AND mf.txt = ? AND mt.txt = ?",
        )
        .get(entity!.id, consumer!.id) as RelationRow | undefined;
      expect(edge).toBeDefined();
    }

    db.close();
  });

  it("links barrel re-exports to the real entity in the source file", async () => {
    write(
      "src/real.tsx",
      `
        export const Real = () => <div />;
        export default function DefaultThing() {
          return <div />;
        }
      `,
    );
    write(
      "src/barrel.ts",
      `
        export { Real } from "./real";
        export { default } from "./real";
      `,
    );
    write(
      "src/BarrelConsumer.tsx",
      `
        import { Real } from "./barrel";
        import DefaultThing from "./barrel";

        export function BarrelConsumer() {
          return (
            <div>
              <Real />
              <DefaultThing />
            </div>
          );
        }
      `,
    );

    const db = await analyze();
    const real = db.db
      .prepare("SELECT id FROM entities WHERE name = 'Real'")
      .get() as EntityRow | undefined;
    if (real) Object.assign(real, db.demapRowIds(real, ["id", "scope_id"]));
    const defaultThing = db.db
      .prepare("SELECT id FROM entities WHERE name = 'DefaultThing'")
      .get() as EntityRow | undefined;
    if (defaultThing) Object.assign(defaultThing, db.demapRowIds(defaultThing, ["id", "scope_id"]));
    expect(real?.id).toBeTruthy();
    expect(defaultThing?.id).toBeTruthy();

    const exports = (
      db.db
        .prepare(
          `SELECT e.* FROM exports e
           JOIN scopes s ON s.id = e.scope_id
           JOIN files f ON f.id = s.file_id
          WHERE f.path LIKE '%barrel.ts'
          ORDER BY e.name`,
        )
        .all() as ExportRow[]
    ).map((row) =>
      db.demapRowIds(row, ["id", "scope_id", "symbol_id", "entity_id"]),
    );

    expect(exports.find((e) => e.name === "Real")?.entity_id).toBe(real!.id);
    expect(exports.find((e) => e.name === "default")?.entity_id).toBe(
      defaultThing!.id,
    );

    const consumer = db.db
      .prepare("SELECT id FROM entities WHERE name = 'BarrelConsumer'")
      .get() as EntityRow | undefined;
    if (consumer) Object.assign(consumer, db.demapRowIds(consumer, ["id", "scope_id"]));
    expect(consumer?.id).toBeTruthy();

    for (const sourceId of [real!.id, defaultThing!.id]) {
      const edge = db.db
        .prepare(
          "SELECT mf.txt AS from_id, mt.txt AS to_id FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id WHERE r.kind = 'render' AND mf.txt = ? AND mt.txt = ?",
        )
        .get(sourceId, consumer!.id) as RelationRow | undefined;
      expect(edge).toBeDefined();
    }

    db.close();
  });

  it("resolves tsconfig baseUrl and paths imports and creates render edges", async () => {
    write(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          baseUrl: "src",
          paths: { "@app/*": ["components/*"] },
        },
      }),
    );
    write(
      "src/components/Thing.tsx",
      `export function Thing() { return <div />; }`,
    );
    write(
      "src/components/Other.tsx",
      `export function Other() { return <span />; }`,
    );
    write(
      "src/App.tsx",
      `
        import { Thing } from "@app/Thing";
        import { Other } from "components/Other";

        export function App() {
          return (
            <div>
              <Thing />
              <Other />
            </div>
          );
        }
      `,
    );

    const db = await analyze();
    const app = db.db
      .prepare("SELECT id FROM entities WHERE name = 'App'")
      .get() as EntityRow | undefined;
    if (app) Object.assign(app, db.demapRowIds(app, ["id", "scope_id"]));

    for (const name of ["Thing", "Other"]) {
      const child = db.db
        .prepare(
          "SELECT id FROM entities WHERE name = ? AND kind NOT IN ('import', 'type')",
        )
        .get(name) as EntityRow | undefined;
    if (child) Object.assign(child, db.demapRowIds(child, ["id", "scope_id"]));
      expect(child?.id).toBeTruthy();

      const edge = db.db
        .prepare(
          "SELECT mf.txt AS from_id, mt.txt AS to_id FROM relations r JOIN id_map mf ON mf.n = r.from_id JOIN id_map mt ON mt.n = r.to_id WHERE r.kind = 'render' AND mf.txt = ? AND mt.txt = ?",
        )
        .get(child!.id, app!.id) as RelationRow | undefined;
      expect(edge).toBeDefined();
    }

    db.close();
  });

  it("links .map callback parameters to the iterated props of function and class components", async () => {
    write(
      "src/MapLinks.tsx",
      `
        import React from "react";

        export function ArticlePreview({ article }: { article: string }) {
          return <div>{article}</div>;
        }

        export function Item({ item }: { item: string }) {
          return <div>{item}</div>;
        }

        export function FunctionParent({ articles }: { articles: string[] }) {
          return (
            <div>
              {articles.map((article) => (
                <ArticlePreview article={article} />
              ))}
            </div>
          );
        }

        export class ClassParent extends React.Component<{
          items: string[];
        }> {
          render() {
            return (
              <div>
                {this.props.items.map((i) => (
                  <Item item={i} />
                ))}
              </div>
            );
          }
        }
      `,
    );

    const db = await analyze();
    const propId = (component: string, prop: string): string => {
      const row = db.db
        .prepare(
          "SELECT mf.txt AS id FROM entities e JOIN id_map mf ON mf.n = e.id WHERE e.name = ? AND e.kind = 'prop' AND mf.txt LIKE ?",
        )
        .get(prop, `%:prop:${prop}`) as { id: string } | undefined;
    if (row) row.id = db.demapId(row.id) as string;
      const scoped = db.db
        .prepare(
          `SELECT e.id FROM entities e
             JOIN scopes s ON s.id = e.scope_id
            WHERE e.kind = 'prop' AND e.name = ?
              AND s.entity_id = (SELECT id FROM entities WHERE name = ?)`,
        )
        .get(prop, component) as { id: string } | undefined;
    if (scoped) scoped.id = db.demapId(scoped.id) as string;
      expect(row?.id).toBeTruthy();
      expect(scoped?.id).toBeTruthy();
      return scoped!.id;
    };

    const articlesProp = propId("FunctionParent", "articles");
    const itemsProp = propId("ClassParent", "items");

    type Dep = {
      name?: string;
      valueId?: string;
      valuePath?: string[];
    };
    const renders = (db.db
      .prepare("SELECT * FROM renders WHERE tag IN ('ArticlePreview', 'Item')")
      .all() as RenderRow[]).map((r) => db.demapRowIds(r, ["id", "parent_entity_id", "parent_render_id", "symbol_id"]));

    const articleRender = renders.find((r) => r.tag === "ArticlePreview");
    const articleDeps = (
      JSON.parse(articleRender!.data_json) as { dependencies?: Dep[] }
    ).dependencies ?? [];
    const articleDep = articleDeps.find((d) => d.name === "article");
    expect(articleDep?.valueId).toBe(articlesProp);
    expect(articleDep?.valuePath).toEqual(["articles"]);

    const itemRender = renders.find((r) => r.tag === "Item");
    const itemDeps = (
      JSON.parse(itemRender!.data_json) as { dependencies?: Dep[] }
    ).dependencies ?? [];
    const itemDep = itemDeps.find((d) => d.name === "item");
    expect(itemDep?.valueId).toBe(itemsProp);
    expect(itemDep?.valuePath).toEqual(["items"]);

    db.close();
  });

  it("chains nested .map parameters back to the outer prop path", async () => {
    write(
      "src/NestedMaps.tsx",
      `
        export function CommentItem({ item }: { item: string }) {
          return <span>{item}</span>;
        }

        export function Post({
          posts,
        }: {
          posts: Array<{ id: string; comments: string[] }>;
        }) {
          return (
            <div>
              {posts.map((post) => (
                <section key={post.id}>
                  {post.comments.map((comment) => (
                    <CommentItem item={comment} />
                  ))}
                </section>
              ))}
            </div>
          );
        }
      `,
    );

    const db = await analyze();
    const postsProp = db.db
      .prepare(
        `SELECT e.id FROM entities e
           JOIN scopes s ON s.id = e.scope_id
          WHERE e.kind = 'prop' AND e.name = 'posts'
            AND s.entity_id = (SELECT id FROM entities WHERE name = 'Post' AND kind = 'component')`,
      )
      .get() as { id: string } | undefined;
    if (postsProp) postsProp.id = db.demapId(postsProp.id) as string;
    expect(postsProp?.id).toBeTruthy();

    type Dep = { name?: string; valueId?: string; valuePath?: string[] };
    const loops = (db.db
      .prepare("SELECT * FROM renders WHERE tag = 'Loop' AND kind = 'loop'")
      .all() as RenderRow[]).map((r) => db.demapRowIds(r, ["id", "parent_entity_id", "parent_render_id", "symbol_id"]));
    expect(loops.length).toBe(2);

    const innerLoop = loops.find((r) => {
      const deps = (JSON.parse(r.data_json) as { dependencies?: Dep[] })
        .dependencies;
      return deps?.some((d) => d.name === "post");
    });
    const innerDeps = (
      JSON.parse(innerLoop!.data_json) as { dependencies?: Dep[] }
    ).dependencies ?? [];
    const postDep = innerDeps.find((d) => d.name === "post");
    expect(postDep?.valueId).toBe(postsProp!.id);
    expect(postDep?.valuePath).toEqual(["posts", "comments"]);

    const commentRender = db.db
      .prepare("SELECT * FROM renders WHERE tag = 'CommentItem'")
      .get() as RenderRow | undefined;
    const commentDeps = (
      JSON.parse(commentRender!.data_json) as { dependencies?: Dep[] }
    ).dependencies ?? [];
    const commentDep = commentDeps.find((d) => d.name === "item");
    expect(commentDep?.valueId).toBe(postsProp!.id);
    expect(commentDep?.valuePath).toEqual(["posts", "comments"]);

    db.close();
  });

  it("persists cross-file renders after dependency resolution", async () => {
    write(
      "src/Child.tsx",
      `export function Child() { return <div />; }`,
    );
    write(
      "src/Parent.tsx",
      `
        import { Child } from "./Child";

        export function Parent() {
          const label = "x";
          return <Child label={label} />;
        }
      `,
    );

    const db = await analyze();
    const child = db.db
      .prepare(
        "SELECT id FROM entities WHERE name = 'Child' AND kind NOT IN ('import', 'type')",
      )
      .get() as EntityRow | undefined;
    if (child) Object.assign(child, db.demapRowIds(child, ["id", "scope_id"]));
    expect(child?.id).toBeTruthy();

    const render = db.db
      .prepare("SELECT * FROM renders WHERE tag = 'Child'")
      .get() as RenderRow | undefined;
    if (render)
      Object.assign(
        render,
        db.demapRowIds(render, [
          "id",
          "parent_entity_id",
          "parent_render_id",
          "symbol_id",
        ]),
      );
    expect(render).toBeDefined();
    expect(render!.id).not.toBe(child!.id);

    const data = JSON.parse(render!.data_json) as {
      srcId?: string;
      dependencies?: Array<{ name?: string; valueId?: string }>;
    };
    // The row is keyed by render site; relations/definitions still target the
    // child entity.
    expect(data.srcId).toBe(child!.id);
    expect(
      data.dependencies?.some((dep) => dep.name === "label"),
    ).toBe(true);

    db.close();
  });

  it("uses a stable placeholder id when a rendered component cannot be resolved", async () => {
    write(
      "src/App.tsx",
      `
        export function App() {
          return (
            <div>
              <Missing />
            </div>
          );
        }
      `,
    );

    const db = await analyze();
    const render = db.db
      .prepare("SELECT * FROM renders WHERE tag = 'Missing'")
      .get() as RenderRow | undefined;
    expect(render).toBeDefined();

    const data = JSON.parse(render!.data_json) as { srcId?: string };
    expect(data.srcId).toBe("unresolved:Missing");

    const emptyRelations = db.db
      .prepare(
        "SELECT from_id, to_id, kind FROM relations WHERE from_id = '' OR to_id = ''",
      )
      .all() as RelationRow[];
    expect(emptyRelations).toEqual([]);

    db.close();
  });
});

