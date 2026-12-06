import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  analyzePath,
  collectSourceFiles,
  computePriority,
  joinRoutePath,
  normalizeRoutePath,
  toProjectPath,
} from "@nexiq/extension-sdk";
import { ReactRouterScanner } from "../src/scanner.js";

describe("path helpers", () => {
  it("normalizes route paths and dot segments", () => {
    expect(normalizeRoutePath("users//:id/")).toBe("/users/:id");
    expect(normalizeRoutePath("/a/./b/../c")).toBe("/a/c");
    expect(normalizeRoutePath("")).toBe("/");
    expect(normalizeRoutePath("/")).toBe("/");
  });

  it("joins parent and child route paths", () => {
    expect(joinRoutePath("/", "users")).toBe("/users");
    expect(joinRoutePath("/users", ":id")).toBe("/users/:id");
    expect(joinRoutePath("/users", null)).toBe("/users");
    expect(joinRoutePath("/users", "/absolute")).toBe("/absolute");
    expect(joinRoutePath("/users", "/")).toBe("/");
    expect(joinRoutePath("/users", ".")).toBe("/users");
  });

  it("classifies static, dynamic, optional and catch-all segments", () => {
    expect(analyzePath("/users/:id")).toEqual({
      fullPath: "/users/:id",
      segmentNames: ["users"],
      dynamicParams: ["id"],
      routeKind: "dynamic",
    });
    expect(analyzePath("/files/*").routeKind).toBe("catch-all");
    expect(analyzePath("/files/:splat*").routeKind).toBe("catch-all");
    expect(analyzePath("/optional/:id?").routeKind).toBe("optional-catch-all");
    expect(analyzePath("/users/:id/edit").segmentNames).toEqual([
      "users",
      "edit",
    ]);
    expect(analyzePath("/").routeKind).toBe("static");
  });

  it("computes priorities by specificity", () => {
    expect(computePriority("static", 0, false, true)).toBe(1000);
    expect(computePriority("static", 1, true, false)).toBe(901);
    expect(computePriority("static", 1, false, false)).toBe(601);
    expect(computePriority("dynamic", 1, false, false)).toBe(401);
    expect(computePriority("optional-catch-all", 1, false, false)).toBe(201);
    expect(computePriority("catch-all", 1, false, false)).toBe(101);
  });

  it("walks directories, accepts a single source file and rejects outside paths", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-paths-"));
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.mkdirSync(path.join(root, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "a.tsx"), "export const a = 1;");
    fs.writeFileSync(path.join(root, "node_modules", "skip.tsx"), "export {};");
    fs.writeFileSync(path.join(root, "readme.md"), "# hi");

    expect(collectSourceFiles(path.join(root, "src", "a.tsx"))).toEqual([
      path.join(root, "src", "a.tsx"),
    ]);
    expect(collectSourceFiles(path.join(root, "readme.md"))).toEqual([]);
    expect(collectSourceFiles(path.join(root, "missing"))).toEqual([]);
    expect(collectSourceFiles(root)).toEqual([path.join(root, "src", "a.tsx")]);

    expect(toProjectPath(root, path.join(root, "src", "a.tsx"))).toBe(
      "/src/a.tsx",
    );
    expect(toProjectPath(root, "/elsewhere/file.tsx")).toBe("/elsewhere/file.tsx");

    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe("scanner detection edge cases", () => {
  let root: string;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-detect-"));
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("uses analysisPaths for detection", () => {
    const pkgDir = path.join(root, "packages", "app");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ devDependencies: { "react-router": "^7.0.0" } }),
    );
    const db = new Database(":memory:");
    const scanner = new ReactRouterScanner();
    expect(
      scanner.supported({
        db,
        projectRoot: root,
        analysisPaths: [pkgDir],
      }),
    ).toBe(true);
    db.close();
  });

  it("ignores unreadable or non-object manifests", () => {
    const invalid = path.join(root, "invalid");
    fs.mkdirSync(invalid, { recursive: true });
    fs.writeFileSync(path.join(invalid, "package.json"), "{not json");
    const nullManifest = path.join(root, "null-manifest");
    fs.mkdirSync(nullManifest, { recursive: true });
    fs.writeFileSync(path.join(nullManifest, "package.json"), "null");
    const peerRouter = path.join(root, "peer-router");
    fs.mkdirSync(peerRouter, { recursive: true });
    fs.writeFileSync(
      path.join(peerRouter, "package.json"),
      JSON.stringify({ peerDependencies: { "react-router-dom": "^7.0.0" } }),
    );

    const db = new Database(":memory:");
    const scanner = new ReactRouterScanner();
    expect(scanner.supported({ db, projectRoot: invalid })).toBe(true);
    expect(scanner.supported({ db, projectRoot: nullManifest })).toBe(true);
    expect(scanner.supported({ db, projectRoot: peerRouter })).toBe(true);
    db.close();
  });
});
