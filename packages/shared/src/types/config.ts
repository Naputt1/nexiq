export interface SubProject {
  name: string;
  path: string;
}

export interface NexiqConfig {
  entry?: string;
  aliases?: Record<string, string>;
  extensions?: string[];
  dependencyDepth?: number;
  analysisPath?: string;
  analysisPaths?: string[];
  ignorePatterns?: string[];
  ignoreSubProjects?: string[];
  /**
   * Analysis tier for a cold run. `"index"` stores imports, exports,
   * declarations and TS types only, which makes the first run of a large
   * project much faster; the MCP server deepens individual files when a query
   * needs props or edges. Defaults to `"full"`.
   */
  analysisTier?: "index" | "full";
}
