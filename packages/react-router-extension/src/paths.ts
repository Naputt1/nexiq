import fs from "node:fs";
import path from "node:path";
import type { RouteKind } from "@nexiq/shared";

/** Source extensions the scanner understands. */
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx"]);

/** Directories that never contain application routes. */
const IGNORED_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "build",
  ".next",
  ".vite",
  ".git",
  ".nexiq",
]);

/**
 * Normalize a route path to the leading-slash, no-trailing-slash form used by
 * `routes.path_pattern` (e.g. "users//:id/" -> "/users/:id"). Dot segments are
 * resolved; an empty result is the root path "/".
 */
export function normalizeRoutePath(input: string): string {
  const segments: string[] = [];
  for (const segment of input.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

/**
 * Join a parent route path with a child `path` prop. An absolute child resets
 * to the root; a missing child (index route) keeps the parent path.
 */
export function joinRoutePath(parent: string, child: string | null): string {
  if (child === null) {
    return normalizeRoutePath(parent);
  }
  if (child.startsWith("/")) {
    return normalizeRoutePath(child);
  }
  const base = normalizeRoutePath(parent);
  if (normalizeRoutePath(child) === "/") {
    return base;
  }
  return normalizeRoutePath(`${base === "/" ? "" : base}/${child}`);
}

export interface AnalyzedPath {
  fullPath: string;
  segmentNames: string[];
  dynamicParams: string[];
  routeKind: RouteKind;
}

/** Split a full path into static segment names, dynamic params and a kind. */
export function analyzePath(fullPath: string): AnalyzedPath {
  const segments = normalizeRoutePath(fullPath).split("/").filter(Boolean);
  const segmentNames: string[] = [];
  const dynamicParams: string[] = [];
  let routeKind: RouteKind = "static";

  for (const segment of segments) {
    if (segment === "*") {
      dynamicParams.push("*");
      routeKind = "catch-all";
      continue;
    }
    if (segment.startsWith(":")) {
      const raw = segment.slice(1);
      const optional = raw.endsWith("?");
      const splat = raw.endsWith("*");
      dynamicParams.push(raw.replace(/[*?]$/, ""));
      if (splat) {
        routeKind = "catch-all";
      } else if (optional) {
        routeKind = "optional-catch-all";
      } else if (routeKind === "static") {
        routeKind = "dynamic";
      }
      continue;
    }
    segmentNames.push(segment);
  }

  return {
    fullPath: normalizeRoutePath(fullPath),
    segmentNames,
    dynamicParams,
    routeKind,
  };
}

/**
 * Deterministic priority: root wins, then index routes, then static segments,
 * dynamic params, optional catch-alls and finally catch-alls. Deeper routes
 * rank higher within the same kind.
 */
export function computePriority(
  kind: RouteKind,
  depth: number,
  isIndex: boolean,
  isRoot: boolean,
): number {
  if (isRoot) {
    return 1000;
  }
  if (isIndex) {
    return 900 + depth;
  }
  const base =
    kind === "static"
      ? 600
      : kind === "dynamic"
        ? 400
        : kind === "optional-catch-all"
          ? 200
          : 100;
  return base + depth;
}

/** Recursively collect source files under a root, sorted and deduplicated. */
export function collectSourceFiles(root: string): string[] {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(root);
  } catch {
    return [];
  }
  if (stat.isFile()) {
    return SOURCE_EXTENSIONS.has(path.extname(root)) ? [root] : [];
  }

  const files: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRECTORIES.has(entry.name)) {
          walk(fullPath);
        }
      } else if (
        entry.isFile() &&
        SOURCE_EXTENSIONS.has(path.extname(entry.name))
      ) {
        files.push(fullPath);
      }
    }
  };
  walk(root);
  return files;
}

/**
 * Convert an absolute source path to the leading-slash, project-relative form
 * used as `files.path` by the analyser.
 */
export function toProjectPath(root: string, absolutePath: string): string {
  const relative = path.relative(root, absolutePath);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return absolutePath.split(path.sep).join("/");
  }
  return `/${relative.split(path.sep).join("/")}`;
}
