/**
 * Normalized API endpoint contracts ("contracts" in cross-service
 * matching terms). One record describes a single provider or consumer
 * occurrence of an endpoint: a backend route handler, a frontend
 * `fetch` call, an OpenAPI operation, a tRPC procedure, and so on.
 *
 * Provider and consumer records that describe the same endpoint share
 * a canonical `contractId`:
 *
 * - HTTP: `http::<METHOD>::<normalized path>` where every path
 *   parameter is positional (`{p1}`, `{p2}`, ...), so a provider
 *   declaring `/users/{id}` and a consumer calling
 *   `/users/${userId}` produce the same id.
 * - tRPC: `trpc::<router>.<procedure>`.
 *
 * Patterns are modeled on the route tables in `./routes.js`: scanners
 * persist contracts as rows (see `EndpointRow`) and consumers read
 * them back through `DatabaseData.endpoint_contracts`.
 */

/** Contract family. Open-ended so extensions can add kinds. */
export type EndpointKind =
  | "http"
  | "trpc"
  | "graphql"
  | "websocket"
  | (string & {});

/** Whether the record serves the endpoint or calls it. */
export type EndpointRole = "provider" | "consumer";

/**
 * Where the record was extracted from:
 * - `code`: framework call/annotation patterns in source code
 * - `file-based`: derived from the file path (Next.js, SvelteKit, ...)
 * - `openapi`: read from an OpenAPI/Swagger spec file
 * - `inferred`: recovered through a wrapper (TanStack Query, aliases)
 */
export type EndpointSource =
  | "code"
  | "file-based"
  | "openapi"
  | "inferred"
  | (string & {});

/** HTTP method, uppercased. `ANY` covers `all()`/catch-all handlers. */
export type EndpointMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "HEAD"
  | "OPTIONS"
  | "ANY"
  | (string & {});

/**
 * Free-form per-contract metadata persisted in `data_json`. The known
 * fields below are the shared vocabulary adapters should prefer;
 * adapters may add their own keys.
 */
export interface EndpointData {
  /** Developer-written path before positional normalization. */
  originalPath?: string;
  /** Parameter names in declaration order, parallel to `{p1}`... */
  pathParamNames?: string[];
  /** `static` | `parametric` | `wildcard` */
  routeKind?: string;
  /** Join prefix applied by the route-prefix pass, when any. */
  mountPrefix?: string;
  /** tRPC router namespace. */
  router?: string | undefined;
  /** tRPC procedure name. */
  procedure?: string | undefined;
  /** Request body type name (or symbol id when resolved). */
  requestType?: string;
  /** Response body type name (or symbol id when resolved). */
  responseType?: string;
  /** Declared response status codes. */
  statusCodes?: number[];
  /** `extracted` | `partial` | `none` */
  schemaSource?: string;
  /** TanStack Query wrapper kind: query | mutation | infinite-query | ... */
  tanstackKind?: string;
  /** Normalized TanStack Query key (non-literal segments collapsed). */
  queryKey?: unknown;
  /** Symbol the TanStack `queryFn`/`mutationFn` resolved to. */
  queryFnSymbol?: string | null | undefined;
  /** Wrapper-inlining depth (0 = direct HTTP call). */
  wrapperDepth?: number;
  /** HTTP client that carries the call: fetch | axios | ... */
  httpClient?: string;
  [key: string]: unknown;
}

/** One provider/consumer occurrence, as adapters produce it. */
export interface EndpointContract {
  /** Canonical contract id shared by matching provider/consumer. */
  id: string;
  kind: EndpointKind;
  role: EndpointRole;
  /** Owning framework/adapter name, e.g. `express`, `nextjs`. */
  framework: string;
  source: EndpointSource;
  /** Extraction confidence in [0, 1]. */
  confidence: number;
  /** HTTP method (kind `http` only). */
  method?: EndpointMethod | undefined;
  /** Normalized path with positional params (kind `http` only). */
  path?: string | undefined;
  /** tRPC router (kind `trpc` only). */
  router?: string | undefined;
  /** tRPC procedure (kind `trpc` only). */
  procedure?: string | undefined;
  /** Graph symbol the contract attaches to (handler or caller). */
  symbolId?: string | null | undefined;
  filePath?: string | undefined;
  line?: number | undefined;
  column?: number | undefined;
  data?: EndpointData | undefined;
}

/** Persisted row in the `endpoint_contracts` table. */
export interface EndpointRow {
  /** Occurrence id, unique per row (not the canonical contract id). */
  id: string;
  /** Canonical contract id shared by matching records. */
  contract_id: string;
  kind: string;
  role: EndpointRole;
  framework: string;
  source: string;
  method: string | null;
  path_pattern: string | null;
  symbol_id: string | null;
  file_path: string | null;
  line: number | null;
  column: number | null;
  confidence: number;
  data_json: string | null;
}
