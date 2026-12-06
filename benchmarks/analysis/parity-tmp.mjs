import { analyzeProject } from "@nexiq/analyser";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = process.argv[2];
const opts = {
  fileWorkerThreads: 2,
  packageConcurrency: 2,
  onPhase: () => {},
};

const graphMem = await analyzeProject(root, { ...opts, persist: false });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-parity-"));
const graphPersist = await analyzeProject(root, {
  ...opts,
  persist: true,
  packageDbDir: path.join(tmp, "packages"),
  centralSqlitePath: path.join(tmp, "ws.sqlite"),
});
const a = JSON.stringify(graphMem);
const b = JSON.stringify(graphPersist);
console.log(
  JSON.stringify({
    filesTotal: Object.keys(graphPersist.files).length,
    resolveErrors: graphPersist.resolve.length,
    memFiles: Object.keys(graphMem.files).length,
    memResolve: graphMem.resolve.length,
    bytesMem: a.length,
    bytesPersist: b.length,
    identical: a === b,
  }),
);
fs.rmSync(tmp, { recursive: true, force: true });
