#!/usr/bin/env node
// Build the native analyser addon and place it next to this script's crate.
//
// `cargo build` emits a platform dylib (`libnexiq_analyser_native.dylib` on
// macOS, `.so` on Linux, `.dll` on Windows). Node loads any file with a napi
// entry symbol regardless of extension, so the dylib is copied to the
// conventional `nexiq-analyser-native.node` name the shim looks for.
//
// This is the `@napi-rs/cli` "equivalent": it needs cargo, not the CLI, and it
// does not add a runtime dependency. CI does not run it.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const crateDir = path.resolve(here, "../../native");
const manifestPath = path.join(crateDir, "Cargo.toml");
const addonPath = path.join(crateDir, "nexiq-analyser-native.node");
const debug = process.argv.includes("--debug");
const profile = debug ? "debug" : "release";

const dylibName =
  process.platform === "win32"
    ? "nexiq_analyser_native.dll"
    : process.platform === "darwin"
      ? "libnexiq_analyser_native.dylib"
      : "libnexiq_analyser_native.so";

function fail(message) {
  console.error(`native:build: ${message}`);
  process.exit(1);
}

const cargo = spawnSync("cargo", ["--version"], { encoding: "utf8" });
if (cargo.error || cargo.status !== 0) {
  fail(
    "cargo was not found on PATH. Install Rust (https://rustup.rs) and retry; " +
      "the native addon is optional and the JS analyser does not need it.",
  );
}

const started = Date.now();
const args = ["build", "--manifest-path", manifestPath];
if (!debug) args.push("--release");
const build = spawnSync("cargo", args, { stdio: "inherit" });
if (build.status !== 0) {
  fail(`cargo build exited with ${build.status ?? "a signal"}`);
}

const builtPath = path.join(crateDir, "target", profile, dylibName);
if (!fs.existsSync(builtPath)) {
  fail(`cargo did not produce ${builtPath}`);
}
fs.copyFileSync(builtPath, addonPath);

const bytes = fs.statSync(addonPath).size;
console.log(
  `native:build: ${path.relative(process.cwd(), addonPath)} ` +
    `(${(bytes / 1024 / 1024).toFixed(2)} MiB, ${profile}, ` +
    `${((Date.now() - started) / 1000).toFixed(1)}s)`,
);
