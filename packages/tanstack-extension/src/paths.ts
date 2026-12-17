import { normalizeRoutePath } from "@nexiq/extension-sdk";

/** File extensions recognized for TanStack file routes, by precedence. */
export const ROUTE_FILE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js"] as const;

/**
 * Base file names that are never TanStack file routes. TanStack Router has no
 * `loading.tsx`/`error.tsx` file convention — loading and error states are
 * `loader`/`component` concerns of the owning route, so such files are skipped
 * instead of being scanned as URL routes.
 */
const SKIPPED_BASE_NAMES = new Set(["loading", "error"]);

/** Classification of a TanStack route file within its directory. */
export type RouteFileKind =
  | "root"
  | "index"
  | "dirLayout"
  | "pathless"
  | "leaf";

/** A parsed TanStack route file name. */
export interface ParsedRouteFile {
  fileName: string;
  kind: RouteFileKind;
  /** For pathless layouts: the layout name without the leading underscore. */
  layoutName: string | null;
  /**
   * Dot-notation files whose first segment is a pathless layout marker
   * (`_auth.profile.tsx`): the layout name without the leading underscore,
   * which parents this file's row. Null for plain files.
   */
  pathlessParentName: string | null;
  /** URL segment markers (static or `:param`) the file contributes. */
  segments: string[];
  /** True when the file is a `.lazy.tsx` variant. */
  isLazy: boolean;
}

/**
 * Parse one TanStack route file name into its semantics:
 * `__root.tsx` is the tree root, dot-notation files split into segments
 * (`$postId.edit.tsx` -> `/:postId/edit`), a trailing `.index` segment
 * collapses to its parent path (`posts.index.tsx` -> `/posts`) and a trailing
 * `.route` segment marks the layout for the preceding segments
 * (`posts.route.tsx` -> the `/posts` layout). A leading `_name` segment is a
 * URL-invisible pathless layout: alone (`_name.tsx`) it emits the layout row
 * itself, followed by more segments (`_auth.profile.tsx`) it parents the
 * leaf at the remaining segments. `(group)` segments are pathless and
 * contribute nothing; a leading `$` marks a dynamic param. A trailing
 * `.lazy` marks the lazy variant of a route. Segments starting with `-`
 * are non-route files. Returns null for non-source files and skipped base
 * names.
 */
export function parseRouteFileName(fileName: string): ParsedRouteFile | null {
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0) {
    return null;
  }
  const extension = fileName.slice(dot);
  if (!(ROUTE_FILE_EXTENSIONS as readonly string[]).includes(extension)) {
    return null;
  }
  let base = fileName.slice(0, dot);
  let isLazy = false;
  if (base.endsWith(".lazy")) {
    isLazy = true;
    base = base.slice(0, -".lazy".length);
  }
  if (SKIPPED_BASE_NAMES.has(base)) {
    return null;
  }
  if (base === "__root") {
    return {
      fileName,
      kind: "root",
      layoutName: null,
      pathlessParentName: null,
      segments: [],
      isLazy,
    };
  }
  let parts = base.split(".");
  // TanStack ignores files whose name starts with "-".
  if (parts.some((part) => part.startsWith("-") && part.length > 1)) {
    return null;
  }
  let pathlessParentName: string | null = null;
  if (
    parts.length > 1 &&
    parts[0].startsWith("_") &&
    parts[0].length > 1
  ) {
    pathlessParentName = parts[0].slice(1);
    parts = parts.slice(1);
  }
  let kind: RouteFileKind = "leaf";
  const last = parts[parts.length - 1];
  if (last === "index") {
    kind = "index";
    parts = parts.slice(0, -1);
  } else if (last === "route" || (parts.length === 1 && last === "lazy")) {
    kind = "dirLayout";
    parts = parts.slice(0, -1);
  }
  if (
    kind === "leaf" &&
    pathlessParentName === null &&
    parts.length === 1 &&
    parts[0].startsWith("_") &&
    parts[0].length > 1
  ) {
    return {
      fileName,
      kind: "pathless",
      layoutName: parts[0].slice(1),
      pathlessParentName: null,
      segments: [],
      isLazy,
    };
  }
  const segments = parts
    .filter(
      (part) =>
        !(part.startsWith("(") && part.endsWith(")") && part.length > 2),
    )
    .map((part) =>
      part.startsWith("$")
        ? part.length > 1
          ? `:${part.slice(1)}`
          : "*"
        : part,
    )
    .filter((part) => part.length > 0 && part !== ":");
  if (kind === "leaf" && segments.length === 0) {
    return null;
  }
  return { fileName, kind, layoutName: null, pathlessParentName, segments, isLazy };
}

/** Stable identity of a route slot inside one directory, for lazy merging. */
function slotKey(file: ParsedRouteFile): string {
  if (file.kind === "pathless") {
    return `pathless:${file.layoutName ?? ""}`;
  }
  return `${file.kind}:${file.segments.join("/")}`;
}

/** A route slot after merging `.lazy` twins with their non-lazy sibling. */
export interface MergedRouteFile extends ParsedRouteFile {
  /** True when the route had a `.lazy` twin (or is itself the lazy variant). */
  lazy: boolean;
}

/**
 * Merge `.lazy` twins into their non-lazy sibling so a route never yields two
 * rows: when both exist the non-lazy file wins and the merged slot is flagged
 * lazy; when only the lazy variant exists it is kept and flagged. The result
 * is deterministic regardless of input order.
 */
export function mergeLazyFiles(files: readonly ParsedRouteFile[]): MergedRouteFile[] {
  const slots = new Map<string, MergedRouteFile>();
  for (const file of [...files].sort((a, b) =>
    a.fileName.localeCompare(b.fileName),
  )) {
    const key = slotKey(file);
    const current = slots.get(key);
    if (!current) {
      slots.set(key, { ...file, lazy: file.isLazy });
      continue;
    }
    if (current.isLazy && !file.isLazy) {
      slots.set(key, { ...file, lazy: true });
    } else {
      current.lazy = true;
    }
  }
  return [...slots.values()];
}

/**
 * URL segment a directory name contributes: plain names pass through, a
 * leading `$` marks a dynamic param (`$postId` -> `:postId`) and a leading
 * underscore or a `(group)` name marks a URL-invisible pathless group (null).
 */
export function dirUrlSegment(name: string): string | null {
  if (
    (name.startsWith("_") && name.length > 1) ||
    (name.startsWith("(") && name.endsWith(")") && name.length > 2)
  ) {
    return null;
  }
  if (name.startsWith("$")) {
    const param = name.slice(1);
    // A bare `$` directory is the catch-all splat segment.
    return param.length > 0 ? `:${param}` : "*";
  }
  return name;
}

/** Build the URL path pattern from URL-visible segment markers. */
export function buildUrlPath(segments: readonly string[]): string {
  return normalizeRoutePath(segments.join("/"));
}
