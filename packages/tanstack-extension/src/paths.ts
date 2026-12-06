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
  /** URL segment markers (static or `:param`) the file contributes. */
  segments: string[];
  /** True when the file is a `.lazy.tsx` variant. */
  isLazy: boolean;
}

/**
 * Parse one TanStack route file name into its semantics:
 * `__root.tsx` is the tree root, `index.tsx` the directory's page,
 * `route.tsx` the directory's layout, `_name.tsx` a URL-invisible pathless
 * layout, and other names contribute URL segments where a leading `$` marks a
 * dynamic param and dots nest further segments (`$postId.edit.tsx` ->
 * `/:postId/edit`). A trailing `.lazy` marks the lazy variant of a route.
 * Returns null for non-source files and skipped base names.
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
    return { fileName, kind: "root", layoutName: null, segments: [], isLazy };
  }
  if (base === "index") {
    return { fileName, kind: "index", layoutName: null, segments: [], isLazy };
  }
  if (base === "route" || base === "lazy") {
    return {
      fileName,
      kind: "dirLayout",
      layoutName: null,
      segments: [],
      isLazy,
    };
  }
  if (base.startsWith("_") && base.length > 1) {
    return {
      fileName,
      kind: "pathless",
      layoutName: base.slice(1),
      segments: [],
      isLazy,
    };
  }
  const segments = base
    .split(".")
    .map((part) => (part.startsWith("$") ? `:${part.slice(1)}` : part))
    .filter((part) => part.length > 0 && part !== ":");
  if (segments.length === 0) {
    return null;
  }
  return { fileName, kind: "leaf", layoutName: null, segments, isLazy };
}

/** Stable identity of a route slot inside one directory, for lazy merging. */
function slotKey(file: ParsedRouteFile): string {
  if (file.kind === "pathless") {
    return `pathless:${file.layoutName ?? ""}`;
  }
  if (file.kind === "leaf") {
    return `leaf:${file.segments.join("/")}`;
  }
  return file.kind;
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
 * underscore marks a URL-invisible pathless group (null).
 */
export function dirUrlSegment(name: string): string | null {
  if (name.startsWith("_") && name.length > 1) {
    return null;
  }
  if (name.startsWith("$")) {
    const param = name.slice(1);
    return param.length > 0 ? `:${param}` : name;
  }
  return name;
}

/** Build the URL path pattern from URL-visible segment markers. */
export function buildUrlPath(segments: readonly string[]): string {
  return normalizeRoutePath(segments.join("/"));
}
