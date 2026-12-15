import fs from "node:fs";
import path from "node:path";
import type { EndpointContract } from "@nexiq/shared";
import type { RouteScanner, RouteScanContext } from "@nexiq/extension-sdk";
import {
  buildHttpContractId,
  initEndpointTables,
  refreshEndpointTables,
  toProjectPath,
} from "@nexiq/extension-sdk";
import {
  extractOperations,
  hasSpecMarker,
  type SpecFormat,
} from "./extract.js";

/** Framework value persisted in endpoint rows. */
export const FRAMEWORK = "openapi";

const SPEC_EXTENSIONS = new Set([".json", ".yaml", ".yml"]);
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  ".git",
  ".next",
  "coverage",
]);
/** Bounded scan: spec files are small and few; cap the walk anyway. */
const MAX_SPEC_FILES = 64;
const MAX_SPEC_BYTES = 2 * 1024 * 1024;

interface SpecFile {
  absolutePath: string;
  format: SpecFormat;
  content: string;
}

function formatFor(fileName: string): SpecFormat | null {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === ".json") return "json";
  if (ext === ".yaml" || ext === ".yml") return "yaml";
  return null;
}

/**
 * Walk a root (bounded, skipping build/vendor dirs) collecting files
 * that are actual OpenAPI/Swagger documents, not just *.json names.
 */
function findSpecFiles(root: string): SpecFile[] {
  const found: SpecFile[] = [];
  const stack: string[] = [root];
  while (stack.length > 0 && found.length < MAX_SPEC_FILES) {
    const dir = stack.pop() ?? "";
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          stack.push(full);
        }
        continue;
      }
      if (!entry.isFile() || !SPEC_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        continue;
      }
      const format = formatFor(entry.name);
      if (format === null) {
        continue;
      }
      try {
        const stat = fs.statSync(full);
        if (stat.size > MAX_SPEC_BYTES) {
          continue;
        }
        const content = fs.readFileSync(full, "utf8");
        if (hasSpecMarker(content, format)) {
          found.push({ absolutePath: full, format, content });
        }
      } catch {
        // unreadable candidate: skip
      }
      if (found.length >= MAX_SPEC_FILES) {
        break;
      }
    }
  }
  return found;
}

/**
 * Scanner that reads OpenAPI/Swagger documents in the project and
 * persists one HTTP provider contract per operation, using the same
 * canonical ids as code-extracted providers so the matcher can pair
 * specs with code consumers (and code providers). Specs carry no
 * handler symbol — pairing flows through the contract id only.
 */
export class OpenApiScanner implements RouteScanner {
  readonly id = FRAMEWORK;
  readonly framework = FRAMEWORK;

  supported(context: RouteScanContext): boolean {
    const roots =
      context.analysisPaths && context.analysisPaths.length > 0
        ? context.analysisPaths
        : [context.projectRoot];
    return roots.some((root) => findSpecFiles(root).length > 0);
  }

  scan(context: RouteScanContext): void {
    const { db, projectRoot } = context;
    initEndpointTables(db);
    const roots =
      context.analysisPaths && context.analysisPaths.length > 0
        ? context.analysisPaths
        : [projectRoot];

    const contracts: EndpointContract[] = [];
    for (const root of roots) {
      for (const spec of findSpecFiles(root)) {
        const relToProject = path.relative(projectRoot, spec.absolutePath);
        const filePath = relToProject.startsWith("..")
          ? toProjectPath(root, spec.absolutePath)
          : toProjectPath(projectRoot, spec.absolutePath);
        for (const operation of extractOperations(spec.content, spec.format)) {
          contracts.push({
            id: buildHttpContractId(operation.method, operation.path),
            kind: "http",
            role: "provider",
            framework: FRAMEWORK,
            source: "openapi",
            confidence: spec.format === "yaml" ? 0.95 : 0.9,
            method: operation.method,
            path: operation.path,
            filePath,
            line: operation.line > 0 ? operation.line : undefined,
            data: {
              schemaSource: "extracted",
              ...(operation.operationId !== undefined
                ? { operationId: operation.operationId }
                : {}),
              ...(operation.requestType !== undefined
                ? { requestType: operation.requestType }
                : {}),
              ...(operation.responseType !== undefined
                ? { responseType: operation.responseType }
                : {}),
              statusCodes: operation.statusCodes,
            },
          });
        }
      }
    }

    refreshEndpointTables(db, contracts, { framework: FRAMEWORK });
  }
}
