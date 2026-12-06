import type { RouteData, RouteKind, RouteType } from "@nexiq/shared";
import { normalizeRoutePath } from "@nexiq/extension-sdk";

/** File extensions recognized for App Router special files, by precedence. */
export const ROUTE_FILE_EXTENSIONS = [".tsx", ".ts", ".jsx", ".js"] as const;

/** Special App Router file base names mapped to their route type. */
const SPECIAL_FILES: Record<string, RouteType> = {
  page: "page",
  layout: "layout",
  loading: "loading",
  error: "error",
  "not-found": "not-found",
  template: "template",
  route: "route",
  default: "default",
};

/** Classification of a single App Router folder name. */
export type SegmentKind =
  | "static"
  | "dynamic"
  | "catch-all"
  | "optional-catch-all"
  | "invisible";

/** A parsed App Router folder name. */
export interface ParsedSegment {
  /** Raw folder name, e.g. "[slug]" or "(marketing)". */
  name: string;
  kind: SegmentKind;
  /** URL path marker in Next.js syntax; null for URL-invisible folders. */
  urlSegment: string | null;
  /** Dynamic parameter name; null for static or URL-invisible folders. */
  paramName: string | null;
  /** True for `(group)` folders, which do not appear in the URL. */
  isGroup: boolean;
  /** True for `@slot` folders, which do not appear in the URL. */
  isSlot: boolean;
}

/**
 * Parse one App Router folder name into its URL semantics:
 * plain folders are static segments, `[param]` dynamic, `[...param]`
 * catch-all, `[[...param]]` optional catch-all, while `(group)` and `@slot`
 * folders group hierarchically without appearing in the URL.
 */
export function parseSegment(name: string): ParsedSegment {
  if (name.length > 2 && name.startsWith("(") && name.endsWith(")")) {
    return {
      name,
      kind: "invisible",
      urlSegment: null,
      paramName: null,
      isGroup: true,
      isSlot: false,
    };
  }
  if (name.length > 1 && name.startsWith("@")) {
    return {
      name,
      kind: "invisible",
      urlSegment: null,
      paramName: null,
      isGroup: false,
      isSlot: true,
    };
  }
  const optionalCatchAll = /^\[\[\.\.\.([^\]]+)\]\]$/.exec(name);
  if (optionalCatchAll?.[1]) {
    return {
      name,
      kind: "optional-catch-all",
      urlSegment: name,
      paramName: optionalCatchAll[1],
      isGroup: false,
      isSlot: false,
    };
  }
  const catchAll = /^\[\.\.\.([^\]]+)\]$/.exec(name);
  if (catchAll?.[1]) {
    return {
      name,
      kind: "catch-all",
      urlSegment: name,
      paramName: catchAll[1],
      isGroup: false,
      isSlot: false,
    };
  }
  const dynamic = /^\[([^\]]+)\]$/.exec(name);
  if (dynamic?.[1]) {
    return {
      name,
      kind: "dynamic",
      urlSegment: name,
      paramName: dynamic[1],
      isGroup: false,
      isSlot: false,
    };
  }
  return {
    name,
    kind: "static",
    urlSegment: name,
    paramName: null,
    isGroup: false,
    isSlot: false,
  };
}

/**
 * Classify a URL path built from segments. Later dynamic segments win, while
 * plain dynamic params only upgrade an otherwise static path (mirroring the
 * SDK's `analyzePath` semantics).
 */
export function classifyRouteKind(
  segments: readonly ParsedSegment[],
): RouteKind {
  let kind: RouteKind = "static";
  for (const segment of segments) {
    if (segment.kind === "catch-all") {
      kind = "catch-all";
    } else if (segment.kind === "optional-catch-all") {
      kind = "optional-catch-all";
    } else if (segment.kind === "dynamic" && kind === "static") {
      kind = "dynamic";
    }
  }
  return kind;
}

/** Build the URL path pattern from URL-visible segments, in Next.js syntax. */
export function buildUrlPath(segments: readonly ParsedSegment[]): string {
  const markers = segments.flatMap((segment) =>
    segment.urlSegment === null ? [] : [segment.urlSegment],
  );
  return normalizeRoutePath(markers.join("/"));
}

/** Structured RouteData payload for a route at the given segments. */
export function buildRouteData(
  segments: readonly ParsedSegment[],
  groups: readonly string[],
  slots: readonly string[],
  flags?: readonly string[],
): RouteData {
  const dynamicParams = segments.flatMap((segment) =>
    segment.paramName === null ? [] : [segment.paramName],
  );
  const data: RouteData = {
    fullPath: buildUrlPath(segments),
    segmentNames: segments.flatMap((segment) =>
      segment.kind === "static" && segment.urlSegment !== null
        ? [segment.urlSegment]
        : [],
    ),
    dynamicParams,
    hasParams: dynamicParams.length > 0,
  };
  if (groups.length > 0) {
    data.groupNames = [...groups];
  }
  if (slots.length > 0) {
    data.parallelSlots = [...slots];
  }
  if (flags && flags.length > 0) {
    data.flags = [...flags];
  }
  return data;
}

/** Classify a special App Router file name into its route type. */
export function classifyRouteFile(fileName: string): RouteType | null {
  const dot = fileName.lastIndexOf(".");
  if (dot <= 0) {
    return null;
  }
  const extension = fileName.slice(dot);
  if (!(ROUTE_FILE_EXTENSIONS as readonly string[]).includes(extension)) {
    return null;
  }
  return SPECIAL_FILES[fileName.slice(0, dot)] ?? null;
}

/** One recognized special file of a directory. */
export interface RouteFileEntry {
  fileName: string;
  routeType: RouteType;
}

function extensionRank(fileName: string): number {
  const extension = fileName.slice(fileName.lastIndexOf("."));
  return ROUTE_FILE_EXTENSIONS.indexOf(
    extension as (typeof ROUTE_FILE_EXTENSIONS)[number],
  );
}

/**
 * Pick at most one file per special type from a directory's file names,
 * preferring extensions in ROUTE_FILE_EXTENSIONS order. Non-special files are
 * ignored. The result is deterministic regardless of input order.
 */
export function pickRouteFiles(
  fileNames: readonly string[],
): RouteFileEntry[] {
  const byType = new Map<RouteType, string>();
  for (const fileName of fileNames) {
    const routeType = classifyRouteFile(fileName);
    if (routeType === null) {
      continue;
    }
    const current = byType.get(routeType);
    if (current === undefined || extensionRank(fileName) < extensionRank(current)) {
      byType.set(routeType, fileName);
    }
  }
  return [...byType.entries()].map(([routeType, fileName]) => ({
    fileName,
    routeType,
  }));
}

const DEFAULT_DECLARATION_NAME =
  /export\s+default\s+(?:abstract\s+)?(?:async\s+)?(?:function\s*\*?\s*|class\s+)([A-Za-z_$][\w$]*)/;

const DEFAULT_IDENTIFIER_NAME =
  /export\s+default\s+(?!abstract\b|async\b|function\b|class\b)(?![{[(/"'`+\-\d])([A-Za-z_$][\w$]*)\s*(?:;|$)/m;

/**
 * Best-effort detection of a default export's component name without full
 * parsing: `export default function Page`, `export default class Page` or
 * `export default Page;`. Returns null for anonymous or expression defaults
 * and for files without a default export.
 */
export function findDefaultExportName(source: string): string | null {
  const declaration = DEFAULT_DECLARATION_NAME.exec(source);
  if (declaration?.[1]) {
    return declaration[1];
  }
  const identifier = DEFAULT_IDENTIFIER_NAME.exec(source);
  return identifier?.[1] ?? null;
}
