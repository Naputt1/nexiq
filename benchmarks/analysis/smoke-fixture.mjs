// Smoke-test the synthetic fixture generator against the analyser pipeline.
// Usage: node smoke-fixture.mjs [--files 300] [--keep]
//
// 1. generates a fixture in a fresh temp dir (see src/gen-fixture.ts),
// 2. runs dist/case.js with persist:false and root=<generated dir>,
// 3. prints the CaseResult JSON (expect filesTotal ~N, resolveErrors 0),
// 4. removes the temp dir unless --keep.
// Run `npm run build` first if dist/case.js is missing.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = { files: 300, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const flag = eq !== -1 ? arg.slice(0, eq) : arg;
    const inline = eq !== -1 ? arg.slice(eq + 1) : undefined;
    const next = () => inline ?? argv[++i];
    switch (flag) {
      case "--files":
        args.files = Number.parseInt(next() ?? "", 10);
        break;
      case "--keep":
        args.keep = true;
        break;
      default:
        throw new Error(`Unknown flag: ${flag}`);
    }
  }
  return args;
}

function run(cmd, cmdArgs) {
  return new Promise((resolve) => {
    const child = spawn(cmd, cmdArgs, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => resolve({ code: 1, stdout, stderr: String(e) }));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const args = parseArgs(process.argv.slice(2));
const caseScript = path.join(SCRIPT_DIR, "dist", "case.js");
if (!fs.existsSync(caseScript)) {
  console.error(`dist/case.js missing; run \`npm run build\` in ${SCRIPT_DIR} first`);
  process.exit(1);
}

const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-fixture-smoke-"));
console.log(`Fixture dir: ${fixtureDir}`);
try {
  const gen = await run(process.execPath, [
    path.join(SCRIPT_DIR, "src", "gen-fixture.ts"),
    fixtureDir,
    "--files",
    String(args.files),
  ]);
  process.stdout.write(gen.stdout);
  if (gen.code !== 0) {
    process.stderr.write(gen.stderr);
    throw new Error(`Fixture generation failed with code ${gen.code}`);
  }

  const payload = {
    project: `fixture-smoke-${args.files}`,
    mode: "serial",
    fileWorkerThreads: 1,
    rep: 1,
    persist: false,
    root: fixtureDir,
  };
  const result = await run(process.execPath, [caseScript, JSON.stringify(payload)]);
  const lines = result.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  if (result.code !== 0 || !last) {
    process.stderr.write(result.stderr);
    throw new Error(`case.js failed with code ${result.code}`);
  }
  const parsed = JSON.parse(last);
  console.log(JSON.stringify(parsed, null, 2));

  const failed =
    parsed.error ||
    parsed.filesTotal === 0 ||
    Math.abs(parsed.filesTotal - args.files) > args.files * 0.02 ||
    parsed.resolveErrors > 0;
  if (failed) {
    console.error(
      `Smoke FAILED: filesTotal=${parsed.filesTotal} resolveErrors=${parsed.resolveErrors} error=${parsed.error ?? "none"}`,
    );
    process.exitCode = 1;
  } else {
    console.log(
      `Smoke OK: filesTotal=${parsed.filesTotal} resolveErrors=${parsed.resolveErrors} durationMs=${Math.round(parsed.durationMs)}`,
    );
  }
} finally {
  if (args.keep) {
    console.log(`Keeping fixture dir: ${fixtureDir}`);
  } else {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
}
