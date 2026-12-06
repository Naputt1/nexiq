import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeGraphJson } from "./stream-output.ts";
import { FileDB } from "./db/fileDB.ts";
import { PackageJson } from "./db/packageJson.ts";
import type { JsonData } from "@nexiq/shared";

function fixtureGraph(): JsonData {
  return {
    src: "/fixture/src",
    files: {
      "a.tsx": {
        path: "a.tsx",
        fingerPrint: "42:1.5",
        hash: "h-a",
        import: {
          "./b": {
            source: "./b",
            localName: "b",
            importedName: "b",
          },
        },
        export: { b: { id: "a.tsx@b", name: "b" } },
        starExports: ["./c"],
        defaultExport: "a.tsx@b",
        tsTypes: {},
        var: {},
        relations: [],
        entryPoint: { id: "ep-1", kind: "route" },
      },
      "b.tsx": {
        path: "b.tsx",
        fingerPrint: "7:2.0",
        hash: "h-b",
        import: {},
        export: {},
        starExports: [],
        defaultExport: null,
        tsTypes: {
          "t-1": {
            id: "t-1",
            name: 'tricky "name" with \\backslash',
            type: "string",
          },
        },
        var: {},
        relations: [
          { from_id: "b@x", label: "line1\nline2\ttab é中" },
        ],
      },
    },
    edges: [
      { from: "a.tsx@b", to: "b.tsx@x", label: "imports" },
      { from: "b.tsx@x", to: "a.tsx@b", label: "renders" },
    ],
    resolve: [
      {
        type: "comAddRender",
        fileName: "a.tsx",
        tag: "B",
        id: "r-1",
        dependency: "./b",
        loc: { line: 3, column: 1 },
        kind: "component",
        parentId: "p-1",
        srcId: "s-1",
        instanceId: "i-1",
      },
    ],
  } as unknown as JsonData;
}

function tempFile(name: string): string {
  return path.join(
    fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-stream-output-")),
    name,
  );
}

describe("writeGraphJson", () => {
  it("compact output is byte-identical to JSON.stringify(graph)", () => {
    const graph = fixtureGraph();
    const outFile = tempFile("compact.json");

    writeGraphJson(outFile, graph);

    const streamed = fs.readFileSync(outFile, "utf-8");
    expect(streamed).toBe(JSON.stringify(graph));
    expect(JSON.parse(streamed)).toEqual(graph);
  });

  it("pretty output is byte-identical to JSON.stringify(graph, null, 2)", () => {
    const graph = fixtureGraph();
    const outFile = tempFile("pretty.json");

    writeGraphJson(outFile, graph, { pretty: true });

    const streamed = fs.readFileSync(outFile, "utf-8");
    expect(streamed).toBe(JSON.stringify(graph, null, 2));
    expect(JSON.parse(streamed)).toEqual(graph);
  });

  it("handles an empty files record in both modes", () => {
    const graph = fixtureGraph();
    graph.files = {};

    const compact = tempFile("empty-compact.json");
    writeGraphJson(compact, graph);
    expect(fs.readFileSync(compact, "utf-8")).toBe(JSON.stringify(graph));
    expect(JSON.parse(fs.readFileSync(compact, "utf-8"))).toEqual(graph);

    const pretty = tempFile("empty-pretty.json");
    writeGraphJson(pretty, graph, { pretty: true });
    expect(fs.readFileSync(pretty, "utf-8")).toBe(
      JSON.stringify(graph, null, 2),
    );
    expect(JSON.parse(fs.readFileSync(pretty, "utf-8"))).toEqual(graph);
  });

  it("streams from a live FileDB without building the files Record", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-stream-fdb-"));
    fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1;");
    fs.writeFileSync(path.join(dir, "b.ts"), "export const b = 2;");

    const fileDB = new FileDB(dir, new PackageJson(dir));
    fileDB.add("a.ts");
    fileDB.add("b.ts");

    const edges = [
      { from: "a@x", to: "b@y", label: "imports" },
    ] as unknown as JsonData["edges"];
    const resolve = [
      { type: "comAddRender", fileName: "a.ts" },
    ] as unknown as JsonData["resolve"];
    const expected = {
      src: dir,
      files: fileDB.getData(),
      edges,
      resolve,
    };

    const outFile = tempFile("filedb.json");
    writeGraphJson(
      outFile,
      { src: dir, files: fileDB, edges, resolve },
    );

    const streamed = fs.readFileSync(outFile, "utf-8");
    expect(JSON.parse(streamed)).toEqual(JSON.parse(JSON.stringify(expected)));
    // Per-file compact serialization of getData() output is byte-identical to
    // stringifying the whole files Record.
    expect(streamed).toBe(
      JSON.stringify({
        src: dir,
        files: fileDB.getData(),
        edges,
        resolve,
      }),
    );
  });

  describe("iterator files source", () => {
    it("compact output is byte-identical to the Record form", () => {
      const graph = fixtureGraph();
      const outFile = tempFile("iterator-compact.json");

      const entries = Object.entries(graph.files).map(([p, file]) => ({
        path: p,
        file,
      }));
      const count = writeGraphJson(outFile, {
        src: graph.src,
        files: entries,
        edges: graph.edges,
        resolve: graph.resolve,
      });

      const streamed = fs.readFileSync(outFile, "utf-8");
      expect(streamed).toBe(JSON.stringify(graph));
      expect(count).toBe(Object.keys(graph.files).length);
    });

    it("pretty output is byte-identical to the Record form", () => {
      const graph = fixtureGraph();
      const outFile = tempFile("iterator-pretty.json");

      const entries = Object.entries(graph.files).map(([p, file]) => ({
        path: p,
        file,
      }));
      writeGraphJson(
        outFile,
        { src: graph.src, files: entries, edges: graph.edges, resolve: graph.resolve },
        { pretty: true },
      );

      const streamed = fs.readFileSync(outFile, "utf-8");
      expect(streamed).toBe(JSON.stringify(graph, null, 2));
      expect(JSON.parse(streamed)).toEqual(graph);
    });

    it("accepts pre-serialized json entries and stays byte-identical", () => {
      const graph = fixtureGraph();
      const outFile = tempFile("iterator-json.json");

      const entries = Object.entries(graph.files).map(([p, file]) => ({
        path: p,
        json: JSON.stringify(file),
      }));
      writeGraphJson(outFile, {
        src: graph.src,
        files: entries,
        edges: graph.edges,
        resolve: graph.resolve,
      });

      expect(fs.readFileSync(outFile, "utf-8")).toBe(JSON.stringify(graph));
    });

    it("handles an empty iterator in both modes", () => {
      const graph = fixtureGraph();
      graph.files = {};

      const compact = tempFile("iterator-empty-compact.json");
      writeGraphJson(compact, {
        src: graph.src,
        files: [],
        edges: graph.edges,
        resolve: graph.resolve,
      });
      expect(fs.readFileSync(compact, "utf-8")).toBe(JSON.stringify(graph));

      const pretty = tempFile("iterator-empty-pretty.json");
      writeGraphJson(
        pretty,
        {
          src: graph.src,
          files: [],
          edges: graph.edges,
          resolve: graph.resolve,
        },
        { pretty: true },
      );
      expect(fs.readFileSync(pretty, "utf-8")).toBe(
        JSON.stringify(graph, null, 2),
      );
    });

    it("pulls lazily: a generator source is advanced one file at a time", () => {
      const graph = fixtureGraph();
      const outFile = tempFile("generator-lazy.json");

      let pulled = 0;
      function* entries(): Generator<{ path: string; file: unknown }> {
        for (const [p, file] of Object.entries(graph.files)) {
          pulled++;
          yield { path: p, file };
        }
      }
      writeGraphJson(outFile, {
        src: graph.src,
        files: entries(),
        edges: graph.edges,
        resolve: graph.resolve,
      });

      expect(pulled).toBe(Object.keys(graph.files).length);
      expect(fs.readFileSync(outFile, "utf-8")).toBe(JSON.stringify(graph));
    });
  });
});
