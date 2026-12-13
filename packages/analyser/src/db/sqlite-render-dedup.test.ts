import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { analyzeProject } from "../lib.ts";
import { SqliteDB } from "./sqlite.ts";
import { decodeBlobPayload } from "@nexiq/shared/db";
import type { ComponentFile, ComponentFileVar, ComponentInfoRender } from "@nexiq/shared";

const APP = [
  "import { useState } from \"react\";",
  "",
  "export const Panel = ({ title }: { title: string }) => {",
  "  const [open, setOpen] = useState(false);",
  "  return (",
  "    <section>",
  "      <button onClick={() => setOpen((n) => !n)}>{title}</button>",
  "      {open ? <p>open</p> : null}",
  "    </section>",
  "  );",
  "};",
  "",
  "export default Panel;",
  "",
].join("\n");

function varNodes(vars: Record<string, ComponentFileVar>): ComponentFileVar[] {
  const out: ComponentFileVar[] = [];
  for (const v of Object.values(vars)) {
    out.push(v);
    const nested = (v as { var?: Record<string, ComponentFileVar> }).var;
    if (nested) out.push(...varNodes(nested));
  }
  return out;
}

function renderRefs(
  vars: Record<string, ComponentFileVar>,
): Array<{ id: string; marker: boolean }> {
  const out: Array<{ id: string; marker: boolean }> = [];
  for (const v of varNodes(vars)) {
    if (!("render" in v)) continue;
    const render = (v as { render?: unknown }).render;
    const markerId =
      typeof render === "object" && render !== null
        ? (render as Record<string, unknown>).__renderRef
        : undefined;
    out.push(
      typeof markerId === "string"
        ? { id: markerId, marker: true }
        : {
            id: (render as ComponentInfoRender | null)?.id ?? "",
            marker: false,
          },
    );
  }
  return out;
}

function childRenderIds(vars: Record<string, ComponentFileVar>): Set<string> {
  const out = new Set<string>();
  for (const v of varNodes(vars)) {
    const children = (v as { children?: Record<string, ComponentInfoRender> })
      .children;
    if (children) {
      for (const render of Object.values(children)) out.add(render.id);
    }
  }
  return out;
}

describe("sqlite blob render dedup", () => {
  it("stores a reference instead of a second copy and rehydrates identically", async () => {
    const projectDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nexiq-render-dedup-"),
    );
    const dbPath = path.join(projectDir, ".nexiq", "cache.sqlite");
    const appPath = path.join(projectDir, "src", "App.tsx");

    fs.writeFileSync(
      path.join(projectDir, "package.json"),
      JSON.stringify({ name: "render-dedup-fixture", version: "1.0.0" }),
    );
    fs.mkdirSync(path.dirname(appPath), { recursive: true });
    fs.writeFileSync(appPath, APP);

    try {
      const graph = await analyzeProject(projectDir, {
        monorepo: false,
        sqlitePath: dbPath,
        fileWorkerThreads: 1,
      });
      const inMemory = Object.entries(graph.files).find(([key]) =>
        key.endsWith("App.tsx"),
      )?.[1];
      expect(inMemory).toBeDefined();

      const db = new SqliteDB(dbPath, { readonly: true });
      try {
        const persistedPaths = db.getPackageFilePaths();
        const blobPath = persistedPaths.find((p) => p.endsWith("App.tsx"));
        expect(blobPath).toBeDefined();
        const row = db.db
          .prepare("SELECT data_json FROM file_blobs WHERE path = ?")
          .get(blobPath) as { data_json: string | Buffer };
        const stored = JSON.parse(decodeBlobPayload(row.data_json)) as ComponentFile;

        const refs = renderRefs(stored.var);
        expect(refs.some((r) => r.marker)).toBe(true);
        const children = childRenderIds(stored.var);
        for (const ref of refs.filter((r) => r.marker)) {
          // Every marker points at a tree that stayed in the blob.
          expect(children.has(ref.id)).toBe(true);
        }

        const fullBytes = Buffer.byteLength(JSON.stringify(inMemory));
        expect(Buffer.byteLength(row.data_json)).toBeLessThan(fullBytes);

        const rehydrated = db.loadFileResults(blobPath!);
        expect(JSON.stringify(rehydrated)).toBe(JSON.stringify(inMemory));
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("still reads blobs written before the render references existed", async () => {
    const projectDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "nexiq-render-legacy-"),
    );
    const dbPath = path.join(projectDir, ".nexiq", "cache.sqlite");
    const appPath = path.join(projectDir, "src", "App.tsx");

    fs.writeFileSync(
      path.join(projectDir, "package.json"),
      JSON.stringify({ name: "render-legacy-fixture", version: "1.0.0" }),
    );
    fs.mkdirSync(path.dirname(appPath), { recursive: true });
    fs.writeFileSync(appPath, APP);

    try {
      const graph = await analyzeProject(projectDir, {
        monorepo: false,
        sqlitePath: dbPath,
        fileWorkerThreads: 1,
      });
      const inMemory = Object.entries(graph.files).find(([key]) =>
        key.endsWith("App.tsx"),
      )?.[1];
      expect(inMemory).toBeDefined();

      const db = new SqliteDB(dbPath);
      try {
        const blobPath = db
          .getPackageFilePaths()
          .find((p) => p.endsWith("App.tsx"))!;
        // The pre-dedup format: the complete getData() payload, both copies.
        db.db
          .prepare("UPDATE file_blobs SET data_json = ? WHERE path = ?")
          .run(JSON.stringify(inMemory), blobPath);

        const rehydrated = db.loadFileResults(blobPath);
        expect(JSON.stringify(rehydrated)).toBe(JSON.stringify(inMemory));
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });
});
