import fs from "node:fs";
import path from "node:path";
import type { JsonData } from "@nexiq/shared";
import type { FileDB } from "./db/fileDB.ts";

/**
 * Per-file entry of a streamed files source. `file` carries the raw value
 * (stringified here, so output is byte-identical to the Record form in both
 * compact and pretty modes); `json` carries a pre-serialized string.
 */
export type GraphFilesEntry = { path: string; file?: unknown; json?: string };

export type GraphFilesSource =
  | JsonData["files"]
  | FileDB
  // Callback form (FileDB-like): the source serializes each file itself, one
  // at a time, so the files Record never materializes.
  | {
      forEachFileJson(
        callback: (entry: { path: string; json: string }) => void,
        pretty?: boolean,
      ): void;
    }
  // Pull form (iterator/generator): the caller drives the pass lazily, e.g.
  // the workspace fused merge streams one package's file at a time.
  | Iterable<GraphFilesEntry>;

export type WritableGraph = {
  src: string;
  files: GraphFilesSource;
  edges: JsonData["edges"];
  resolve: JsonData["resolve"];
};

function isFileDB(files: GraphFilesSource): files is FileDB {
  return typeof (files as FileDB).forEachFileJson === "function";
}

function isFilesIterable(
  files: GraphFilesSource,
): files is Iterable<GraphFilesEntry> {
  return Symbol.iterator in (files as object);
}

function writeAll(fd: number, chunk: string): void {
  const buf = Buffer.from(chunk, "utf8");
  let written = 0;
  while (written < buf.length) {
    written += fs.writeSync(fd, buf, written);
  }
}

// Structural newlines only: JSON strings never contain raw newlines, so
// re-indenting per line is safe.
function indentLines(json: string, prefix: string): string {
  if (!prefix) return json;
  return json.split("\n").join("\n" + prefix);
}

function stringifyValue(value: unknown, pretty: boolean): string {
  return pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value);
}

/**
 * Serializes a graph to outFile one file at a time, so neither the whole
 * `files` Record (when a FileDB or iterator is given) nor a full
 * JSON.stringify string of the graph ever exists in memory. Byte-identical to
 * JSON.stringify(graph) (compact) / JSON.stringify(graph, null, 2) (pretty)
 * for graphs of the shape {src, files, edges, resolve} as produced by
 * ComponentDB.getData().
 *
 * Returns the number of files written.
 */
export function writeGraphJson(
  outFile: string,
  graph: WritableGraph,
  options: { pretty?: boolean } = {},
): number {
  const pretty = options.pretty === true;
  const l1 = pretty ? "  " : "";
  const l2 = pretty ? "    " : "";
  const colon = pretty ? ": " : ":";

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const fd = fs.openSync(outFile, "w");
  let fileCount = 0;
  try {
    writeAll(fd, pretty ? "{\n" : "{");
    writeAll(
      fd,
      `${l1}"src"${colon}${JSON.stringify(graph.src)},${pretty ? "\n" : ""}`,
    );
    writeAll(fd, pretty ? `${l1}"files": {` : `"files":{`);

    let first = true;
    const emitFile = (filePath: string, fileJson: string) => {
      const key = JSON.stringify(filePath);
      if (pretty) {
        writeAll(
          fd,
          `${first ? "" : ","}\n${l2}${key}: ${indentLines(fileJson, l2)}`,
        );
      } else {
        writeAll(fd, `${first ? "" : ","}${key}:${fileJson}`);
      }
      first = false;
      fileCount++;
    };

    if (isFileDB(graph.files)) {
      graph.files.forEachFileJson((entry) => emitFile(entry.path, entry.json), pretty);
    } else if (isFilesIterable(graph.files)) {
      for (const entry of graph.files) {
        emitFile(
          entry.path,
          entry.json ?? stringifyValue(entry.file, pretty),
        );
      }
    } else {
      for (const [filePath, file] of Object.entries(graph.files)) {
        emitFile(filePath, stringifyValue(file, pretty));
      }
    }

    writeAll(
      fd,
      first
        ? `},${pretty ? "\n" : ""}`
        : pretty
          ? `\n${l1}},\n`
          : "},",
    );
    writeAll(
      fd,
      `${l1}"edges"${colon}${indentLines(
        stringifyValue(graph.edges, pretty),
        l1,
      )},${pretty ? "\n" : ""}`,
    );
    writeAll(
      fd,
      `${l1}"resolve"${colon}${indentLines(
        stringifyValue(graph.resolve, pretty),
        l1,
      )}${pretty ? "\n" : ""}`,
    );
    writeAll(fd, pretty ? "}" : "}");
  } finally {
    fs.closeSync(fd);
  }
  return fileCount;
}
