/**
 * Lightweight OpenAPI/Swagger operation extraction.
 *
 * Deliberately not a full spec parser (no YAML dependency): JSON specs
 * are parsed structurally, YAML specs are read with an indentation
 * reader that understands the canonical `paths:` layout emitted by
 * common generators. Only what endpoint pairing needs is extracted —
 * method, path, request/response schema `$ref` names, and status
 * codes. Tags, servers, security, and parameters are ignored.
 */

export interface OpenApiOperation {
  method: string;
  path: string;
  operationId?: string;
  requestType?: string;
  responseType?: string;
  statusCodes: number[];
  line: number;
}

export type SpecFormat = "json" | "yaml";

const HTTP_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "trace",
]);

const SCHEMA_REF_PREFIX = "#/components/schemas/";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** First `#/components/schemas/<Name>` `$ref` found under a JSON value. */
function firstSchemaRef(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const ref = value["$ref"];
  if (typeof ref === "string" && ref.startsWith(SCHEMA_REF_PREFIX)) {
    return ref.slice(SCHEMA_REF_PREFIX.length);
  }
  for (const child of Object.values(value)) {
    const found = firstSchemaRef(child);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function extractJsonOperations(spec: Record<string, unknown>): OpenApiOperation[] {
  const paths = spec["paths"];
  if (!isRecord(paths)) {
    return [];
  }
  const operations: OpenApiOperation[] = [];
  for (const [pathKey, pathItem] of Object.entries(paths)) {
    if (!isRecord(pathItem)) {
      continue;
    }
    for (const [methodKey, operation] of Object.entries(pathItem)) {
      const method = methodKey.toLowerCase();
      if (!HTTP_METHODS.has(method) || !isRecord(operation)) {
        continue;
      }
      const responses = operation["responses"];
      const statusCodes: number[] = [];
      let responseType: string | undefined;
      if (isRecord(responses)) {
        for (const [status, response] of Object.entries(responses)) {
          const code = Number.parseInt(status, 10);
          if (Number.isFinite(code)) {
            statusCodes.push(code);
          }
          if (responseType === undefined && (code >= 200 && code < 300)) {
            responseType = firstSchemaRef(response);
          }
        }
      }
      const requestType =
        firstSchemaRef(operation["requestBody"]) ??
        firstSchemaRef(operation["parameters"]);
      const extracted: OpenApiOperation = {
        method: method.toUpperCase(),
        path: pathKey,
        statusCodes: statusCodes.sort((a, b) => a - b),
        line: 0,
      };
      const operationId = stringField(operation, "operationId");
      if (operationId !== undefined) {
        extracted.operationId = operationId;
      }
      if (requestType !== undefined) {
        extracted.requestType = requestType;
      }
      if (responseType !== undefined) {
        extracted.responseType = responseType;
      }
      operations.push(extracted);
    }
  }
  return operations;
}

/**
 * Indentation reader for YAML specs. Assumes the conventional layout
 * (`paths:` at column 0, path entries at 2 spaces, methods at 4,
 * status codes at 8). Tracks `requestBody:`/`responses:` sections
 * within one operation to attribute schema `$ref`s.
 */
function extractYamlOperations(content: string): OpenApiOperation[] {
  const lines = content.split(/\r?\n/);
  const operations: OpenApiOperation[] = [];
  let inPaths = false;
  let currentPath: string | null = null;
  let current: OpenApiOperation | null = null;
  let section: "request" | "response" | null = null;

  const flush = (): void => {
    if (current !== null) {
      operations.push(current);
      current = null;
    }
    section = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (/^paths:\s*$/.test(line)) {
      inPaths = true;
      continue;
    }
    if (!inPaths) {
      continue;
    }
    if (/^\S/.test(line)) {
      break;
    }
    const pathMatch = /^ {2}(\/\S*?):\s*(?:#.*)?$/.exec(line);
    if (pathMatch !== null) {
      flush();
      currentPath = pathMatch[1] ?? null;
      continue;
    }
    const methodMatch = /^ {4}(get|post|put|patch|delete|head|options|trace):\s*$/.exec(
      line,
    );
    if (methodMatch !== null && currentPath !== null) {
      flush();
      current = {
        method: (methodMatch[1] ?? "").toUpperCase(),
        path: currentPath,
        statusCodes: [],
        line: i + 1,
      };
      continue;
    }
    if (current === null) {
      continue;
    }
    if (/^ {6}requestBody:\s*$/.test(line)) {
      section = "request";
      continue;
    }
    if (/^ {6}responses:\s*$/.test(line)) {
      section = "response";
      continue;
    }
    if (/^(\S| {2}\S)/.test(line) && !/^ {4,}\S/.test(line)) {
      section = null;
    }
    const statusMatch = /^ {8}['"]?(\d{3})['"]?:/.exec(line);
    if (statusMatch !== null) {
      const code = Number.parseInt(statusMatch[1] ?? "", 10);
      if (Number.isFinite(code)) {
        current.statusCodes.push(code);
      }
      continue;
    }
    const refMatch = /\$ref:\s*['"]?#\/components\/schemas\/([A-Za-z0-9_.-]+)['"]?/.exec(
      line,
    );
    if (refMatch !== null) {
      const name = refMatch[1];
      if (name !== undefined) {
        if (section === "request" && current.requestType === undefined) {
          current.requestType = name;
        } else if (section === "response" && current.responseType === undefined) {
          current.responseType = name;
        }
      }
      continue;
    }
    const opIdMatch = /^ {6}operationId:\s*(\S+)\s*$/.exec(line);
    if (opIdMatch !== null && opIdMatch[1] !== undefined) {
      current.operationId = opIdMatch[1];
    }
  }
  flush();
  for (const operation of operations) {
    operation.statusCodes.sort((a, b) => a - b);
  }
  return operations;
}

/** True when the content carries an OpenAPI/Swagger marker. */
export function hasSpecMarker(content: string, format: SpecFormat): boolean {
  if (format === "json") {
    try {
      const parsed: unknown = JSON.parse(content);
      return (
        isRecord(parsed) &&
        ("openapi" in parsed || "swagger" in parsed) &&
        isRecord(parsed["paths"])
      );
    } catch {
      return false;
    }
  }
  return /^openapi\s*:|^swagger\s*:/m.test(content) && /^paths\s*:/m.test(content);
}

/** Extract operations from a spec document; `[]` for non-specs. */
export function extractOperations(
  content: string,
  format: SpecFormat,
): OpenApiOperation[] {
  if (format === "json") {
    try {
      const parsed: unknown = JSON.parse(content);
      if (!isRecord(parsed) || !("openapi" in parsed || "swagger" in parsed)) {
        return [];
      }
      return extractJsonOperations(parsed);
    } catch {
      return [];
    }
  }
  if (!/^openapi\s*:|^swagger\s*:/m.test(content)) {
    return [];
  }
  return extractYamlOperations(content);
}
