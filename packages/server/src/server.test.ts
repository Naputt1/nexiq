import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { BackendServer, type SymbolInfoResult } from "./server.js";
import { ProjectManager } from "./projectManager.js";
import { WebSocketServer } from "ws";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { JsonData } from "@nexiq/shared";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";

import type { Extension } from "@nexiq/extension-sdk";

vi.mock("ws");
vi.mock("@modelcontextprotocol/sdk/server/index.js");
vi.mock("@modelcontextprotocol/sdk/server/stdio.js");
vi.mock("./projectManager.js");

describe("BackendServer", () => {
  let server: BackendServer;
  let mockProjectManager: ProjectManager;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockProjectManager = new ProjectManager();
    vi.mocked(mockProjectManager.openProject).mockResolvedValue({
      projectPath: "/test",
      sqlitePath: "/test/db.sqlite",
      extensions: [],
    } as unknown as Awaited<ReturnType<ProjectManager["openProject"]>>);
    vi.mocked(mockProjectManager.getDatabaseData).mockResolvedValue({
      files: [],
      entities: [],
      scopes: [],
      symbols: [],
      renders: [],
      exports: [],
      relations: [],
    });
    vi.mocked(mockProjectManager.gitAnalyzeCommit).mockResolvedValue({
      sqlitePath: "/test/commit.sqlite",
    });
    vi.mocked(mockProjectManager.getAllExtensions).mockReturnValue([]);
    server = new BackendServer(mockProjectManager, 3030);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("MCP Tool Handlers", () => {
    it("should handle get_symbol_info tool", async () => {
      const mockResult = {
        definitions: [
          {
            type: "definition" as const,
            kind: "component",
            name: "App",
            file: "src/App.tsx",
            loc: { line: 1, column: 1 },
            usages: [],
          },
        ],
        externalUsages: [],
      };

      vi.mocked(mockProjectManager.findSymbol).mockResolvedValue(mockResult);

      const args = { projectPath: "/test", query: "App", usages: true };
      const result = await server.handleCallTool({
        name: "get_symbol_info",
        args: args,
      });

      expect(mockProjectManager.findSymbol).toHaveBeenCalledWith(
        "/test",
        "App",
        undefined,
        true,
        false,
        true,
        expect.arrayContaining(["**/node_modules/**"]),
      );

      const content = (result as unknown as { structuredContent: Record<string, unknown> }).structuredContent as {
        definitions: (SymbolInfoResult & { usages?: SymbolInfoResult[] })[];
        externalUsages: SymbolInfoResult[];
      };
      expect(content.definitions).toHaveLength(1);
      expect(content.definitions[0].name).toBe("App");
      expect(content.definitions[0].type).toBe("definition");
      expect(content.definitions[0].usages).toHaveLength(0);
      expect(content.externalUsages).toHaveLength(0);
    });

    it("downgrades graph answers to partial when the stale gate times out", async () => {
      vi.mocked(mockProjectManager.waitForWatcherIdle).mockResolvedValue({
        idle: false,
        dirtyAt: 42,
      });
      vi.mocked(mockProjectManager.findSymbol).mockResolvedValue({
        definitions: [
          {
            type: "definition" as const,
            kind: "component",
            name: "App",
            file: "src/App.tsx",
            loc: { line: 1, column: 1 },
            usages: [],
          },
        ],
        externalUsages: [],
      } as never);

      const result = await server.handleCallTool({
        name: "get_symbol_info",
        args: { projectPath: "/test", query: "App" },
      });
      const content = (
        result as unknown as { structuredContent: Record<string, unknown> }
      ).structuredContent;
      expect(content.completeness).toBe("partial");
      expect(content.partialReason).toContain("stale");
    });

    it("does not gate excluded tools like read_file", async () => {
      vi.mocked(mockProjectManager.waitForWatcherIdle).mockResolvedValue({
        idle: false,
        dirtyAt: 42,
      });
      vi.mocked(mockProjectManager.readFile).mockResolvedValue("hello");

      const result = await server.handleCallTool({
        name: "read_file",
        args: { projectPath: "/test", filePath: "src/App.tsx" },
      });
      expect(mockProjectManager.waitForWatcherIdle).not.toHaveBeenCalled();
      const content = (
        result as unknown as { structuredContent: Record<string, unknown> }
      ).structuredContent;
      expect(content.content).toBe("hello");
    });

    it("should handle get_task_context tool", async () => {
      vi.mocked(mockProjectManager.waitForWatcherIdle).mockResolvedValue({
        idle: true,
      });
      vi.mocked(mockProjectManager.getTaskContext).mockResolvedValue({
        task: "fix the Sidebar",
        candidates: [],
        filesToChange: [],
        neighborhoodComplete: false,
        truncated: false,
        estimatedTokens: 0,
        completeness: "verified",
        searched: { packages: 1, entities: 0 },
      });

      const result = await server.handleCallTool({
        name: "get_task_context",
        args: { projectPath: "/test", task: "fix the Sidebar" },
      });
      expect(mockProjectManager.getTaskContext).toHaveBeenCalledWith(
        "/test",
        expect.objectContaining({ task: "fix the Sidebar" }),
      );
      const content = (
        result as unknown as { structuredContent: Record<string, unknown> }
      ).structuredContent;
      expect(content.task).toBe("fix the Sidebar");
      expect(content.completeness).toBe("verified");
    });

    it("skips the stale wait for a symbol disjoint from dirty files", async () => {
      vi.mocked(mockProjectManager.getDirtyFiles).mockReturnValue([
        "/test/src/Dirty.tsx",
      ]);
      vi.mocked(mockProjectManager.waitForWatcherIdle).mockResolvedValue({
        idle: false,
        dirtyAt: 1,
      });
      vi.mocked(mockProjectManager.findSymbol).mockResolvedValue({
        definitions: [
          {
            kind: "component",
            name: "App",
            file: "src/App.tsx",
            loc: { line: 1, column: 1 },
          },
        ],
        externalUsages: [],
        completeness: "verified",
      } as never);

      const result = await server.handleCallTool({
        name: "get_symbol_info",
        args: { projectPath: "/test", query: "App" },
      });

      expect(mockProjectManager.waitForWatcherIdle).not.toHaveBeenCalled();
      const structured = (
        result as unknown as {
          structuredContent: Record<string, unknown>;
        }
      ).structuredContent;
      expect(structured.completeness).toBe("verified");
    });

    it("still gates and downgrades when the symbol is in a dirty file", async () => {
      vi.mocked(mockProjectManager.getDirtyFiles).mockReturnValue([
        "/test/src/Dirty.tsx",
      ]);
      vi.mocked(mockProjectManager.waitForWatcherIdle).mockResolvedValue({
        idle: false,
        dirtyAt: 1,
      });
      vi.mocked(mockProjectManager.findSymbol).mockResolvedValue({
        definitions: [
          {
            kind: "component",
            name: "App",
            file: "src/Dirty.tsx",
            loc: { line: 1, column: 1 },
          },
        ],
        externalUsages: [],
        completeness: "verified",
      } as never);

      const result = await server.handleCallTool({
        name: "get_symbol_info",
        args: { projectPath: "/test", query: "App" },
      });

      expect(mockProjectManager.waitForWatcherIdle).toHaveBeenCalledTimes(1);
      const structured = (
        result as unknown as {
          structuredContent: Record<string, unknown>;
        }
      ).structuredContent;
      expect(structured.completeness).toBe("partial");
      expect(String(structured.partialReason)).toContain("stale");
    });

    it("gates when DB paths carry the leading-slash project-relative form", async () => {
      // Regression: DB-stored files look like "/src/Usage.tsx" while watcher
      // dirty paths are absolute ("/test/src/Usage.tsx"). A plain
      // path.resolve(root, "/src/Usage.tsx") discards the root, so the
      // intersection was missed and the wait skipped.
      vi.mocked(mockProjectManager.getDirtyFiles).mockReturnValue([
        "/test/src/Usage.tsx",
      ]);
      vi.mocked(mockProjectManager.waitForWatcherIdle).mockResolvedValue({
        idle: false,
        dirtyAt: 1,
      });
      vi.mocked(mockProjectManager.findSymbol).mockResolvedValue({
        definitions: [
          {
            kind: "component",
            name: "App",
            file: "/src/App.tsx",
            loc: { line: 1, column: 1 },
          },
        ],
        externalUsages: [
          {
            kind: "render",
            name: "App",
            file: "/src/Usage.tsx",
            loc: { line: 2, column: 1 },
          },
        ],
        completeness: "verified",
      } as never);

      const result = await server.handleCallTool({
        name: "get_symbol_info",
        args: { projectPath: "/test", query: "App" },
      });

      expect(mockProjectManager.waitForWatcherIdle).toHaveBeenCalledTimes(1);
      const structured = (
        result as unknown as {
          structuredContent: Record<string, unknown>;
        }
      ).structuredContent;
      expect(structured.completeness).toBe("partial");
    });

    it("gates when the symbol cannot be resolved against the stale graph", async () => {
      vi.mocked(mockProjectManager.getDirtyFiles).mockReturnValue([
        "/test/src/Dirty.tsx",
      ]);
      vi.mocked(mockProjectManager.waitForWatcherIdle).mockResolvedValue({
        idle: false,
        dirtyAt: 1,
      });
      vi.mocked(mockProjectManager.findSymbol).mockResolvedValue({
        definitions: [],
        externalUsages: [],
        completeness: "verified",
      } as never);

      const result = await server.handleCallTool({
        name: "get_symbol_info",
        args: { projectPath: "/test", query: "BrandNew" },
      });

      expect(mockProjectManager.waitForWatcherIdle).toHaveBeenCalledTimes(1);
      const structured = (
        result as unknown as {
          structuredContent: Record<string, unknown>;
        }
      ).structuredContent;
      expect(structured.completeness).toBe("partial");
    });

    it("skips the stale wait for get_file_imports on a clean file", async () => {
      vi.mocked(mockProjectManager.getDirtyFiles).mockReturnValue([
        "/test/src/Dirty.tsx",
      ]);
      vi.mocked(mockProjectManager.waitForWatcherIdle).mockResolvedValue({
        idle: false,
        dirtyAt: 1,
      });
      vi.mocked(mockProjectManager.getFileImports).mockResolvedValue({
        file: "src/App.tsx",
        imports: [],
      } as never);

      await server.handleCallTool({
        name: "get_file_imports",
        args: { projectPath: "/test", filePath: "src/App.tsx" },
      });

      expect(mockProjectManager.waitForWatcherIdle).not.toHaveBeenCalled();
    });

    it("should batch get_symbol_info over queries[] with aggregated completeness", async () => {
      vi.mocked(mockProjectManager.findSymbol).mockImplementation(
        async (_path, name) =>
          ({
            definitions:
              name === "App"
                ? [
                    {
                      kind: "component",
                      name: "App",
                      file: "src/App.tsx",
                      loc: { line: 1, column: 1 },
                    },
                  ]
                : [],
            externalUsages: [],
            completeness: name === "App" ? "verified" : "partial",
            ...(name === "App"
              ? {}
              : { partialReason: "resolved via barrel only" }),
          }) as never,
      );

      const result = await server.handleCallTool({
        name: "get_symbol_info",
        args: { projectPath: "/test", queries: ["App", "Missing"] },
      });
      const structured = (
        result as unknown as {
          structuredContent: Record<string, unknown>;
        }
      ).structuredContent;

      expect(mockProjectManager.findSymbol).toHaveBeenCalledTimes(2);
      expect(structured.queries).toEqual(["App", "Missing"]);
      const perQuery = structured.results as Array<Record<string, unknown>>;
      expect(perQuery).toHaveLength(2);
      expect(perQuery[0]!.completeness).toBe("verified");
      expect(perQuery[1]!.completeness).toBe("partial");
      expect(structured.completeness).toBe("partial");
      expect(String(structured.partialReason)).toContain("Missing:");
      expect(String(structured.hint)).toContain("Missing");
    });

    it("should reject get_symbol_info without query or queries", async () => {
      await expect(
        server.handleCallTool({
          name: "get_symbol_info",
          args: { projectPath: "/test" },
        }),
      ).rejects.toThrow(/requires `query` or a non-empty `queries` array/);
    });

    it("should cap oversized get_symbol_info lists and downgrade to partial", async () => {
      const usages = Array.from({ length: 60 }, (_, i) => ({
        kind: "jsx",
        name: "Hot",
        file: `src/U${i}.tsx`,
        loc: { line: 1, column: 1 },
      }));
      const references = Array.from({ length: 55 }, (_, i) => ({
        kind: "export",
        name: "Hot",
        file: `src/barrel${i}.ts`,
        loc: { line: 1, column: 1 },
      }));
      const externalUsages = Array.from({ length: 70 }, (_, i) => ({
        kind: "jsx",
        name: "Hot",
        file: `src/E${i}.tsx`,
        loc: { line: 2, column: 1 },
      }));
      vi.mocked(mockProjectManager.findSymbol).mockResolvedValue({
        definitions: [
          {
            kind: "component",
            name: "Hot",
            file: "src/Hot.tsx",
            loc: { line: 1, column: 1 },
            usages,
          },
        ],
        references,
        externalUsages,
        completeness: "verified",
      } as never);

      const result = await server.handleCallTool({
        name: "get_symbol_info",
        args: { projectPath: "/test", query: "Hot", usages: true },
      });
      const structured = (
        result as unknown as {
          structuredContent: Record<string, unknown>;
        }
      ).structuredContent;

      const defs = structured.definitions as Array<Record<string, unknown>>;
      expect(defs).toHaveLength(1);
      expect((defs[0]!.usages as unknown[]).length).toBe(50);
      expect(defs[0]!.usagesTotal).toBe(60);
      expect((structured.references as unknown[]).length).toBe(50);
      expect(structured.referencesTotal).toBe(55);
      expect((structured.externalUsages as unknown[]).length).toBe(50);
      expect(structured.externalUsagesTotal).toBe(70);
      expect(structured.completeness).toBe("partial");
      expect(String(structured.partialReason)).toContain("capped at 50");
    });

    it("should cap oversized get_relations edges and keep true totals", async () => {
      const outgoing = Array.from({ length: 150 }, (_, i) => ({
        kind: "renders",
        toName: `Child${i}`,
        toId: `id-${i}`,
        file: "src/App.tsx",
        line: 1,
        column: 1,
      }));
      vi.mocked(mockProjectManager.getRelations).mockResolvedValue({
        symbolId: "app",
        symbolName: "App",
        totalOutgoing: 150,
        totalIncoming: 0,
        completeness: "verified",
        outgoing,
        incoming: [],
      } as never);

      const result = await server.handleCallTool({
        name: "get_relations",
        args: { projectPath: "/test", symbolId: "app" },
      });
      const structured = (
        result as unknown as {
          structuredContent: Record<string, unknown>;
        }
      ).structuredContent;

      expect((structured.outgoing as unknown[]).length).toBe(100);
      expect(structured.totalOutgoing).toBe(150);
      expect(structured.truncated).toBe(true);
      expect(structured.completeness).toBe("partial");
      expect(String(structured.partialReason)).toContain("capped at 100");
    });

    it("should cap oversized get_field_accesses results", async () => {
      const results = Array.from({ length: 80 }, (_, i) => ({
        file: `src/F${i}.tsx`,
        line: 1,
        column: 1,
        owner: "state",
        accessPath: ["count"],
        displayLabel: "count",
        context: [],
      }));
      vi.mocked(mockProjectManager.getFieldAccesses).mockResolvedValue({
        symbol: "App",
        fieldPath: "count",
        results,
        completeness: "verified",
      } as never);

      const result = await server.handleCallTool({
        name: "get_field_accesses",
        args: { projectPath: "/test", query: "App", fieldPath: "count" },
      });
      const structured = (
        result as unknown as {
          structuredContent: Record<string, unknown>;
        }
      ).structuredContent;

      expect((structured.results as unknown[]).length).toBe(50);
      expect(structured.resultsTotal).toBe(80);
      expect(structured.completeness).toBe("partial");
      expect(String(structured.partialReason)).toContain("capped at 50");
    });

    it("should handle get_symbol_info tool with loc: false", async () => {
      const mockResult = {
        definitions: [
          {
            type: "definition" as const,
            kind: "component",
            name: "App",
            file: "src/App.tsx",
            loc: { line: 1, column: 1 },
            usages: [],
          },
        ],
        externalUsages: [],
      };

      vi.mocked(mockProjectManager.findSymbol).mockResolvedValue(mockResult);

      const args = { projectPath: "/test", query: "App", loc: false };
      const result = await server.handleCallTool({
        name: "get_symbol_info",
        args: args,
      });

      expect(mockProjectManager.findSymbol).toHaveBeenCalledWith(
        "/test",
        "App",
        undefined,
        true,
        false,
        false,
        expect.any(Array),
      );

      const content = (result as unknown as { structuredContent: Record<string, unknown> }).structuredContent as {
        definitions: (SymbolInfoResult & { usages?: SymbolInfoResult[] })[];
        externalUsages: SymbolInfoResult[];
      };
      expect(content.definitions[0].loc).toBeDefined();
    });

    it("should handle get_symbol_info tool with nested and external usages", async () => {
      const mockResult = {
        definitions: [
          {
            kind: "component",
            name: "Button",
            file: "src/components/Button.tsx",
            loc: { line: 1, column: 1 },
            usages: [
              {
                kind: "render",
                name: "Button",
                file: "src/App.tsx",
                loc: { line: 10, column: 5 },
                in: "App",
              },
            ],
          },
        ],
        externalUsages: [
          {
            kind: "render",
            name: "ExternalComponent",
            file: "src/External.tsx",
            loc: { line: 5, column: 1 },
            in: "Unknown",
          },
        ],
      };

      vi.mocked(mockProjectManager.findSymbol).mockResolvedValue(mockResult);

      const args = { projectPath: "/test", query: "Button", usages: true };
      const result = await server.handleCallTool({
        name: "get_symbol_info",
        args: args,
      });

      expect(mockProjectManager.findSymbol).toHaveBeenCalledWith(
        "/test",
        "Button",
        undefined,
        true,
        false,
        true,
        expect.any(Array),
      );

      const content = (result as unknown as { structuredContent: Record<string, unknown> }).structuredContent as {
        definitions: (SymbolInfoResult & { usages?: SymbolInfoResult[] })[];
        externalUsages: SymbolInfoResult[];
      };

      expect(content.definitions).toHaveLength(1);
      expect(content.definitions[0].usages).toHaveLength(1);
      expect(content.definitions[0].usages![0].name).toBe("Button");
      expect(content.externalUsages).toHaveLength(1);
      expect(content.externalUsages[0].name).toBe("ExternalComponent");
    });

    it("should handle list_files tool", async () => {
      const mockGraph = {
        files: {
          "src/index.ts": {
            var: {
              v1: {
                id: "v1",
                name: { type: "identifier" as const, name: "main" },
                kind: "normal" as const,
                loc: { line: 1, column: 1 },
              },
            },
          },
        },
      };

      vi.mocked(mockProjectManager.openProject).mockResolvedValue({
        projectPath: "/test",
        extensions: [],
        sqlitePath: "test.sqlite",
        graph: mockGraph as unknown as JsonData,
        nodeDetailCache: new Map(),
      });

      const args = { projectPath: "/test" };
      const result = await server.handleCallTool({
        name: "list_files",
        args: args,
      });

      const content = (result as unknown as { structuredContent: Record<string, unknown> }).structuredContent as { totalFiles: number; files: { path: string }[] };
      expect(content.totalFiles).toBe(1);
      expect(content.files).toHaveLength(1);
      expect(content.files[0].path).toBe("src/index.ts");
    });

    it("should handle read_file tool", async () => {
      vi.mocked(mockProjectManager.readFile).mockResolvedValue("file content");
      const args = { projectPath: "/test", filePath: "src/App.tsx" };
      const result = await server.handleCallTool({
        name: "read_file",
        args: args,
      });
      expect((result as unknown as { structuredContent: { content: string } }).structuredContent.content).toBe(
        "file content",
      );
    });

    it("should handle grep_search tool", async () => {
      const mockResult = [{ file: "src/App.tsx", line: 1, content: "import" }];
      vi.mocked(mockProjectManager.grepSearch).mockResolvedValue(mockResult);
      const args = { projectPath: "/test", pattern: "import" };
      const result = await server.handleCallTool({
        name: "grep_search",
        args: args,
      });
      expect(
        (result as unknown as { structuredContent: { items: unknown } }).structuredContent.items,
      ).toEqual(mockResult);
    });

    it("should open project automatically for list_files tool", async () => {
      const mockGraph = { files: {} };
      vi.mocked(mockProjectManager.openProject).mockResolvedValue({
        projectPath: "/p",
        extensions: [],
        sqlitePath: "test.sqlite",
        graph: mockGraph as unknown as JsonData,
        nodeDetailCache: new Map(),
      });

      const result = await server.handleCallTool({
        name: "list_files",
        args: {
          projectPath: "/p",
        },
      });
      expect(result).toBeDefined();
      expect(mockProjectManager.openProject).toHaveBeenCalledWith(
        "/p",
        undefined,
      );
    });

    it("should handle labeling tools", async () => {
      vi.mocked(mockProjectManager.addLabel).mockResolvedValue(["tag1"]);
      const addResult = await server.handleCallTool({
        name: "add_label",
        args: {
          projectPath: "/p",
          id: "id1",
          label: "tag1",
        },
      });
      expect(
        (addResult as unknown as { structuredContent: { items: unknown } }).structuredContent.items,
      ).toEqual(["tag1"]);

      vi.mocked(mockProjectManager.getLabels).mockResolvedValue({
        id1: ["tag1"],
      });
      const listResult = await server.handleCallTool({
        name: "list_labels",
        args: {
          projectPath: "/p",
        },
      });
      expect(
        (listResult as unknown as { structuredContent: Record<string, unknown> }).structuredContent,
      ).toEqual({
        id1: ["tag1"],
      });

      vi.mocked(mockProjectManager.findEntitiesByLabel).mockResolvedValue([
        "id1",
      ]);
      const searchResult = await server.handleCallTool({
        name: "search_by_label",
        args: {
          projectPath: "/p",
          label: "tag1",
        },
      });
      expect(
        (searchResult as unknown as { structuredContent: { items: unknown } }).structuredContent.items,
      ).toEqual(["id1"]);
    });

    it("should handle enhanced navigation tools", async () => {
      const mockDir = { directories: ["d1"], files: ["f1"] };
      vi.mocked(mockProjectManager.listDirectory).mockResolvedValue(mockDir);
      const dirResult = await server.handleCallTool({
        name: "list_directory",
        args: {
          projectPath: "/p",
          dirPath: "src",
        },
      });
      expect(
        (dirResult as unknown as { structuredContent: Record<string, unknown> }).structuredContent,
      ).toEqual(mockDir);

      const mockOutline = [
        {
          name: "Comp",
          line: 1,
          id: "c1",
          kind: "component" as const,
          type: "function" as const,
        },
      ];
      vi.mocked(mockProjectManager.getFileOutline).mockResolvedValue(
        mockOutline,
      );
      const outlineResult = await server.handleCallTool({
        name: "get_file_outline",
        args: {
          projectPath: "/p",
          filePath: "f1",
        },
      });
      const expectedOutline = mockOutline.map(({ id, ...rest }) => rest);
      expect(
        (outlineResult as unknown as { structuredContent: { items: unknown } }).structuredContent.items,
      ).toEqual(expectedOutline);
    });

    it("should handle symbol exploration tools", async () => {
      const mockLoc = [
        {
          file: "f1",
          line: 1,
          id: "s1",
          name: "S",
          loc: { line: 1, column: 1 },
          kind: "component",
          type: "function",
        },
      ];
      vi.mocked(mockProjectManager.getSymbolLocation).mockResolvedValue(
        mockLoc,
      );
      const locResult = await server.handleCallTool({
        name: "get_symbol_location",
        args: {
          projectPath: "/p",
          query: "S",
        },
      });
      const expectedLoc = mockLoc.map(({ id, ...rest }) => rest);
      expect(
        (locResult as unknown as { structuredContent: { items: unknown } }).structuredContent.items,
      ).toEqual(expectedLoc);

      const mockContent = [
        {
          id: "s1",
          name: "S",
          file: "f1",
          loc: { line: 1, column: 1 },
          kind: "component",
          type: "function",
          content: "code",
        },
      ];
      vi.mocked(mockProjectManager.getSymbolContent).mockResolvedValue(
        mockContent,
      );
      const contentResult = await server.handleCallTool({
        name: "get_symbol_content",
        args: {
          projectPath: "/p",
          query: "S",
        },
      });
      const expectedContent = mockContent.map(({ id, ...rest }) => rest);
      expect(
        (contentResult as unknown as { structuredContent: { items: unknown } }).structuredContent.items,
      ).toEqual(expectedContent);
    });

    it("should handle find_files tool", async () => {
      const mockResult = ["src/App.tsx"];
      vi.mocked(mockProjectManager.findFiles).mockResolvedValue(mockResult);
      const result = await server.handleCallTool({
        name: "find_files",
        args: {
          projectPath: "/p",
          pattern: "App",
        },
      });
      expect(
        (result as unknown as { structuredContent: { items: unknown } }).structuredContent.items,
      ).toEqual(mockResult);
    });

    it("should handle get_file_imports tool", async () => {
      const mockResult = {
        react: {
          localName: "React",
          importedName: "React",
          source: "react",
          type: "default" as const,
          importKind: "value" as const,
        },
      };
      vi.mocked(mockProjectManager.getFileImports).mockResolvedValue(
        mockResult,
      );
      const result = await server.handleCallTool({
        name: "get_file_imports",
        args: {
          projectPath: "/p",
          filePath: "f1",
        },
      });
      expect(
        (result as unknown as { structuredContent: Record<string, unknown> }).structuredContent,
      ).toEqual(mockResult);
    });

    it("should handle get_component_hierarchy tool", async () => {
      const mockResult = {
        component: "App",
        hierarchies: [],
        renderedBy: [],
        completeness: "verified" as const,
      };
      vi.mocked(mockProjectManager.getComponentHierarchy).mockResolvedValue(
        mockResult,
      );
      const result = await server.handleCallTool({
        name: "get_component_hierarchy",
        args: {
          projectPath: "/p",
          componentName: "App",
        },
      });
      expect(
        (result as unknown as { structuredContent: Record<string, unknown> }).structuredContent,
      ).toEqual(mockResult);
    });

    it("should handle run_shell_command tool", async () => {
      const mockResult = { stdout: "ok", stderr: "", exitCode: 0 };
      vi.mocked(mockProjectManager.runShellCommand).mockResolvedValue(
        mockResult,
      );
      const result = await server.handleCallTool({
        name: "run_shell_command",
        args: {
          projectPath: "/p",
          command: "ls",
        },
      });
      expect(
        (result as unknown as { structuredContent: Record<string, unknown> }).structuredContent,
      ).toEqual(mockResult);
    });

    it("should handle list_files tool with large project", async () => {
      const mockGraph = {
        files: Object.fromEntries(
          Array.from({ length: 101 }, (_, i) => [`f${i}.ts`, { var: {} }]),
        ),
      };
      vi.mocked(mockProjectManager.openProject).mockResolvedValue({
        projectPath: "/p",
        extensions: [],
        sqlitePath: "test.sqlite",
        graph: mockGraph as unknown as JsonData,
        nodeDetailCache: new Map(),
      });
      const result = await server.handleCallTool({
        name: "list_files",
        args: {
          projectPath: "/p",
        },
      });
      const content = (result as unknown as { structuredContent: Record<string, unknown> }).structuredContent as { totalFiles: number; files: { path: string; exports?: unknown }[] };
      expect(content.totalFiles).toBe(101);
      expect(content.files[0]).not.toHaveProperty("exports");
    });

    it("keeps total tool description bytes under the ceiling", async () => {
      const listToolsHandler = vi
        .mocked((server as unknown as { mcpServer: Server }).mcpServer)
        .setRequestHandler.mock.calls.find(
          (args) => args[0] === ListToolsRequestSchema,
        )![1] as () => Promise<{
        tools: Array<{ name: string; description?: string }>;
      }>;
      const { tools } = await listToolsHandler();
      const total = tools.reduce(
        (sum, tool) => sum + Buffer.byteLength(tool.description ?? "", "utf8"),
        0,
      );
      // Descriptions are re-sent to the model on every turn; this guards the
      // per-turn schema tax from creeping back up. Raise only with a reason.
      expect(total).toBeLessThanOrEqual(5000);
    });

    it("applies the core tool profile when NEXIQ_TOOL_PROFILE=core and keeps deferred tools searchable", async () => {
      delete process.env.NEXIQ_TOOL_PROFILE;
      const listToolsHandler = vi
        .mocked((server as unknown as { mcpServer: Server }).mcpServer)
        .setRequestHandler.mock.calls.find(
          (args) => args[0] === ListToolsRequestSchema,
        )![1] as () => Promise<{
        tools: Array<{ name: string; description?: string }>;
      }>;
      const full = await listToolsHandler();
      const fullNames = full.tools.map((tool) => tool.name);
      expect(fullNames).toContain("write_file");
      expect(fullNames).not.toContain("tools_search");

      process.env.NEXIQ_TOOL_PROFILE = "core";
      try {
        const core = await listToolsHandler();
        const coreNames = core.tools.map((tool) => tool.name);
        expect(coreNames).toContain("get_task_context");
        expect(coreNames).toContain("tools_search");
        expect(coreNames).not.toContain("write_file");
        expect(coreNames).not.toContain("run_shell_command");
        expect(coreNames).not.toContain("search_by_label");
        expect(JSON.stringify(core.tools).length).toBeLessThan(
          JSON.stringify(full.tools).length * 0.8,
        );

        const byName = (await server.handleCallTool({
          name: "tools_search",
          args: { names: ["write_file"] },
        })) as unknown as {
          structuredContent: { tools: Array<{ name: string }> };
        };
        expect(
          byName.structuredContent.tools.map((tool) => tool.name),
        ).toEqual(["write_file"]);

        const byQuery = (await server.handleCallTool({
          name: "tools_search",
          args: { query: "label" },
        })) as unknown as {
          structuredContent: { tools: Array<{ name: string }> };
        };
        expect(
          byQuery.structuredContent.tools.map((tool) => tool.name),
        ).toContain("add_label");
      } finally {
        delete process.env.NEXIQ_TOOL_PROFILE;
      }
    });

    it("applies the minimal tool profile when NEXIQ_TOOL_PROFILE=minimal", async () => {
      const listToolsHandler = vi
        .mocked((server as unknown as { mcpServer: Server }).mcpServer)
        .setRequestHandler.mock.calls.find(
          (args) => args[0] === ListToolsRequestSchema,
        )![1] as () => Promise<{
        tools: Array<{ name: string; description?: string }>;
      }>;

      delete process.env.NEXIQ_TOOL_PROFILE;
      const full = await listToolsHandler();

      process.env.NEXIQ_TOOL_PROFILE = "core";
      let coreTools: Array<{ name: string; description?: string }>;
      try {
        coreTools = (await listToolsHandler()).tools;
      } finally {
        delete process.env.NEXIQ_TOOL_PROFILE;
      }

      process.env.NEXIQ_TOOL_PROFILE = "minimal";
      try {
        const minimal = await listToolsHandler();
        const names = minimal.tools.map((tool) => tool.name);
        expect(names).toContain("get_task_context");
        expect(names).toContain("find_entity");
        expect(names).toContain("get_symbol_info");
        expect(names).toContain("grep_search");
        expect(names).toContain("tools_search");
        expect(names).not.toContain("get_change_impact");
        expect(names).not.toContain("trace_data_flow");
        expect(names).not.toContain("find_unused_exports");
        expect(names).not.toContain("write_file");
        expect(JSON.stringify(minimal.tools).length).toBeLessThan(
          JSON.stringify(coreTools!).length,
        );
        expect(JSON.stringify(minimal.tools).length).toBeLessThan(
          JSON.stringify(full.tools).length * 0.6,
        );

        // A core-only tool stays discoverable from the minimal listing.
        const found = (await server.handleCallTool({
          name: "tools_search",
          args: { names: ["trace_data_flow"] },
        })) as unknown as {
          structuredContent: { tools: Array<{ name: string }> };
        };
        expect(
          found.structuredContent.tools.map((tool) => tool.name),
        ).toEqual(["trace_data_flow"]);
      } finally {
        delete process.env.NEXIQ_TOOL_PROFILE;
      }
    });

    it("tools_search supports select:, +required, browse, and reports totals", async () => {
      process.env.NEXIQ_TOOL_PROFILE = "minimal";
      try {
        const call = async (args: Record<string, unknown>) =>
          (await server.handleCallTool({
            name: "tools_search",
            args,
          })) as unknown as { structuredContent: Record<string, unknown> };

        // select: returns full schemas in ask order.
        const sel = (await call({
          query: "select:get_relations,get_change_impact",
        })).structuredContent as {
          tools: Array<{
            name: string;
            inputSchema?: { properties?: Record<string, unknown> };
          }>;
          totalDeferred: number;
          truncated: boolean;
        };
        expect(sel.tools.map((tool) => tool.name)).toEqual([
          "get_relations",
          "get_change_impact",
        ]);
        expect(sel.tools[0]!.inputSchema?.properties).toBeDefined();
        expect(sel.totalDeferred).toBeGreaterThanOrEqual(2);
        expect(sel.truncated).toBe(false);

        // +required pins a tool even with a non-matching keyword.
        const req = (await call({ query: "+write_file zzznomatch" }))
          .structuredContent as { tools: Array<{ name: string }> };
        expect(req.tools.map((tool) => tool.name)).toEqual(["write_file"]);

        // Browse: empty query lists available names without schemas.
        const browse = (await call({})).structuredContent as {
          tools: unknown[];
          available: string[];
          hint: string;
        };
        expect(browse.tools).toEqual([]);
        expect(browse.available).toContain("write_file");
        expect(browse.hint).toContain("Deferred tools");
      } finally {
        delete process.env.NEXIQ_TOOL_PROFILE;
      }
    });

    it("should register get_change_impact with an exact seed schema", async () => {
      const listToolsHandler = vi
        .mocked((server as unknown as { mcpServer: Server }).mcpServer)
        .setRequestHandler.mock.calls.find(
          (args) => args[0] === ListToolsRequestSchema,
        )![1] as () => Promise<{
        tools: Array<{
          name: string;
          inputSchema: {
            required?: string[];
            properties: Record<string, unknown>;
          };
        }>;
      }>;
      const { tools } = await listToolsHandler();
      const tool = tools.find((candidate) => candidate.name === "get_change_impact");
      expect(tool).toBeDefined();
      expect(tool!.inputSchema.required).toEqual(["projectPath"]);
      expect(Object.keys(tool!.inputSchema.properties)).toEqual(
        expect.arrayContaining(["symbolId", "symbol", "maxDepth", "kinds"]),
      );
    });

    it("should register get_analysis_status and cancel_analysis tools", async () => {
      const listToolsHandler = vi
        .mocked((server as unknown as { mcpServer: Server }).mcpServer)
        .setRequestHandler.mock.calls.find(
          (args) => args[0] === ListToolsRequestSchema,
        )![1] as () => Promise<{
        tools: Array<{
          name: string;
          inputSchema: { required?: string[] };
        }>;
      }>;
      const { tools } = await listToolsHandler();
      for (const name of ["get_analysis_status", "cancel_analysis"]) {
        const tool = tools.find((candidate) => candidate.name === name);
        expect(tool).toBeDefined();
        expect(tool!.inputSchema.required).toEqual(["projectPath"]);
      }
    });

    it("should handle get_analysis_status tool", async () => {
      vi.mocked(mockProjectManager.getAnalysisStatus).mockResolvedValue({
        analysisTier: "index",
        totalFiles: 10,
        indexFiles: 4,
        deepenedFiles: 6,
        stats: { filesDeepened: 6, calls: 2 },
        deepenInProgress: false,
      });

      const result = await server.handleCallTool({
        name: "get_analysis_status",
        args: { projectPath: "/test" },
      });

      expect(mockProjectManager.getAnalysisStatus).toHaveBeenCalledWith(
        "/test",
        undefined,
      );
      const content = (result as unknown as { structuredContent: Record<string, unknown> }).structuredContent;
      expect(content.analysisTier).toBe("index");
      expect(content.indexFiles).toBe(4);
      expect(content.deepenInProgress).toBe(false);
    });

    it("should handle cancel_analysis tool", async () => {
      vi.mocked(mockProjectManager.cancelAnalysis).mockResolvedValue({
        cancelled: true,
      });

      const result = await server.handleCallTool({
        name: "cancel_analysis",
        args: { projectPath: "/test", subProject: "packages/app" },
      });

      expect(mockProjectManager.cancelAnalysis).toHaveBeenCalledWith(
        "/test",
        "packages/app",
      );
      const content = (result as unknown as { structuredContent: Record<string, unknown> }).structuredContent;
      expect(content.cancelled).toBe(true);
    });

    it("should handle get_change_impact tool", async () => {
      const mockResult = {
        seed: {
          symbolId: "sym-button",
          entityId: "ent-button",
          sourceIndex: 0,
          name: "Button",
          kind: "component",
          file: "/src/Button.tsx",
          sourceFile: "/src/Button.tsx",
          line: 1,
          column: 1,
          distance: 0 as const,
          via: "" as const,
        },
        affected: [
          {
            symbolId: "sym-app",
            name: "App",
            kind: "component",
            file: "/src/App.tsx",
            line: 10,
            column: 5,
            distance: 1,
            via: "render",
          },
        ],
        files: [{ file: "/src/App.tsx", maxDistance: 1, count: 1 }],
        total: 1,
        truncated: false,
        completeness: "partial" as const,
        partialReason: "may be incomplete",
      };
      vi.mocked(mockProjectManager.getChangeImpact).mockResolvedValue(mockResult);

      const result = await server.handleCallTool({
        name: "get_change_impact",
        args: {
          projectPath: "/test",
          subProject: "packages/app",
          symbolId: "sym-button",
          maxDepth: 3,
          kinds: ["render"],
          includeRoutes: true,
          includeTests: true,
          limit: 10,
        },
      });

      expect(mockProjectManager.getChangeImpact).toHaveBeenCalledWith(
        "/test",
        { symbolId: "sym-button", symbol: undefined },
        {
          maxDepth: 3,
          kinds: ["render"],
          includeRoutes: true,
          includeTests: true,
          limit: 10,
        },
        "packages/app",
      );

      const content = (
        result as unknown as { structuredContent: Record<string, unknown> }
      ).structuredContent as {
        affected: Array<{ name: string }>;
        completeness: string;
      };
      expect(content.affected.map((row) => row.name)).toEqual(["App"]);
      expect(content.completeness).toBe("partial");
    });

    it("should pass through a get_change_impact symbol error", async () => {
      vi.mocked(mockProjectManager.getChangeImpact).mockResolvedValue({
        error: 'Symbol "Butto" not found.',
        hint: "Use find_entity.",
        candidates: [{ name: "Button", file: "/src/Button.tsx", symbolId: "sym-button" }],
      });

      const result = await server.handleCallTool({
        name: "get_change_impact",
        args: { projectPath: "/test", symbol: "Butto" },
      });

      const content = (
        result as unknown as { structuredContent: Record<string, unknown> }
      ).structuredContent as { error: string; candidates: unknown[] };
      expect(content.error).toContain("not found");
      expect(content.candidates).toHaveLength(1);
    });

    it("should surface a get_change_impact project failure", async () => {
      vi.mocked(mockProjectManager.getChangeImpact).mockRejectedValue(
        new Error("Project not found"),
      );

      await expect(
        server.handleCallTool({
          name: "get_change_impact",
          args: { projectPath: "/missing", symbol: "Button" },
        }),
      ).rejects.toThrow("Project not found");
    });

    it("should return error if tool is unknown", async () => {
      await expect(
        server.handleCallTool({
          name: "unknown_tool",
          args: {},
        }),
      ).rejects.toThrow("Unknown tool");
    });

    it("should handle list tools request", async () => {
      const listToolsHandler = vi
        .mocked((server as unknown as { mcpServer: Server }).mcpServer)
        .setRequestHandler.mock.calls.find(
          (args) => args[0] === ListToolsRequestSchema,
        )![1] as () => Promise<{ tools: unknown[] }>;
      const result = await listToolsHandler();
      expect(result.tools).toBeDefined();
      expect(
        (result.tools as { name: string }[]).some(
          (t) => t.name === "get_symbol_info",
        ),
      ).toBe(true);
    });

    it("should handle call tool request with error", async () => {
      const callToolHandler = vi
        .mocked((server as unknown as { mcpServer: Server }).mcpServer)
        .setRequestHandler.mock.calls.find(
          (args) => args[0] === CallToolRequestSchema,
        )![1] as (req: {
        params: { name: string };
      }) => Promise<{ isError: boolean }>;

      const result = await callToolHandler({ params: { name: "unknown" } });
      expect(result.isError).toBe(true);
    });

    it("should handle extension tools", async () => {
      const mockExt = {
        id: "ext1",
        mcpTools: [
          {
            name: "tool1",
            description: "desc",
            inputSchema: {},
            handler: vi.fn().mockResolvedValue({ ok: true }),
          },
        ],
      };
      vi.mocked(mockProjectManager.getAllExtensions).mockReturnValue([
        mockExt as unknown as Extension,
      ]);

      // List tools
      const listToolsHandler = vi
        .mocked((server as unknown as { mcpServer: Server }).mcpServer)
        .setRequestHandler.mock.calls.find(
          (args) => args[0] === ListToolsRequestSchema,
        )![1] as () => Promise<{ tools: unknown[] }>;
      const tools = await listToolsHandler();
      expect(
        (tools.tools as { name: string }[]).some(
          (t) => t.name === "ext1_tool1",
        ),
      ).toBe(true);

      // Call tool
      const result = await server.handleCallTool({
        name: "ext1_tool1",
        args: { some: "arg" },
      });
      expect(mockExt.mcpTools[0].handler).toHaveBeenCalled();
      expect(
        (result as unknown as { structuredContent: Record<string, unknown> }).structuredContent,
      ).toEqual({ ok: true });
    });
  });

  describe("WebSocket Handlers", () => {
    let mockWs: {
      send: ReturnType<typeof vi.fn>;
      on: ReturnType<typeof vi.fn>;
    };

    beforeEach(() => {
      mockWs = {
        send: vi.fn(),
        on: vi.fn(),
      };
      server.startWebSocketServer();
      const wssInstance = vi.mocked(WebSocketServer).mock.instances[0];
      const connectionHandler = vi
        .mocked(wssInstance.on)
        .mock.calls.find((args) => args[0] === "connection")![1] as (
        ws: unknown,
      ) => void;
      connectionHandler(mockWs);
    });

    it("should handle open_project message", async () => {
      const messageHandler = mockWs.on.mock.calls.find(
        (args) => args[0] === "message",
      )![1] as (msg: string) => Promise<void>;

      const payload = {
        type: "open_project",
        payload: { projectPath: "/test" },
        requestId: "req-1",
      };

      await messageHandler(JSON.stringify(payload));

      expect(mockProjectManager.openProject).toHaveBeenCalledWith(
        "/test",
        undefined,
        undefined,
      );
      expect(mockWs.send).toHaveBeenCalledWith(
        expect.stringContaining("project_opened"),
      );
      expect(mockWs.send).toHaveBeenCalledWith(
        expect.stringContaining("req-1"),
      );
    });

    it("should handle call_tool message", async () => {
      const messageHandler = mockWs.on.mock.calls.find(
        (args) => args[0] === "message",
      )![1] as (msg: string) => Promise<void>;

      vi.mocked(mockProjectManager.openProject).mockResolvedValue({
        projectPath: "/test",
        db: { db: { prepare: () => ({ all: () => [], get: () => undefined, run: () => ({ changes: 0 }) }) } } as any,
        graph: { files: {} },
      } as any);

      const payload = {
        type: "call_tool",
        payload: { name: "list_files", arguments: { projectPath: "/test" } },
        requestId: "req-3",
      };

      await messageHandler(JSON.stringify(payload));

      expect(mockWs.send).toHaveBeenCalledWith(
        expect.stringContaining("tool_result"),
      );
    });

    it("should pass completeness through call_tool results", async () => {
      const messageHandler = mockWs.on.mock.calls.find(
        (args) => args[0] === "message",
      )![1] as (msg: string) => Promise<void>;

      const toolResult = {
        content: [{ type: "text", text: "{}" }],
        structuredContent: {
          hierarchies: [],
          completeness: "partial",
          partialReason:
            'Child component "External" is not defined in analysed packages; results may be incomplete.',
        },
      };
      vi.spyOn(server, "handleCallTool").mockResolvedValue(
        toolResult as unknown as Awaited<
          ReturnType<BackendServer["handleCallTool"]>
        >,
      );

      await messageHandler(
        JSON.stringify({
          type: "call_tool",
          payload: {
            name: "get_component_hierarchy",
            arguments: { projectPath: "/test", componentName: "App" },
          },
          requestId: "req-completeness",
        }),
      );

      const messages = mockWs.send.mock.calls.map((call) =>
        JSON.parse(String(call[0])),
      );
      const result = messages.find((message) => message.type === "tool_result");
      expect(result.requestId).toBe("req-completeness");
      expect(result.payload.completeness).toBe("partial");
      expect(result.payload.partialReason).toContain("may be incomplete");
      // The original structured content is passed through unchanged.
      expect(result.payload.structuredContent).toEqual(
        toolResult.structuredContent,
      );
    });

    it("should preserve completeness across chunked tool results", async () => {
      const messageHandler = mockWs.on.mock.calls.find(
        (args) => args[0] === "message",
      )![1] as (msg: string) => Promise<void>;

      const toolResult = {
        content: [{ type: "text", text: "x".repeat(1024 * 1024 + 128) }],
        structuredContent: {
          completeness: "verified",
          renderedBy: [],
        },
      };
      vi.spyOn(server, "handleCallTool").mockResolvedValue(
        toolResult as unknown as Awaited<
          ReturnType<BackendServer["handleCallTool"]>
        >,
      );

      await messageHandler(
        JSON.stringify({
          type: "call_tool",
          payload: {
            name: "get_component_hierarchy",
            arguments: { projectPath: "/test", componentName: "App" },
          },
          requestId: "req-chunked",
        }),
      );

      const chunks = mockWs.send.mock.calls
        .map((call) => JSON.parse(String(call[0])))
        .filter((message) => message.type === "chunked_response")
        .sort((a, b) => a.payload.index - b.payload.index);
      expect(chunks.length).toBeGreaterThan(1);
      const reassembled = chunks
        .map((message) => message.payload.chunk)
        .join("");
      const payload = JSON.parse(reassembled);
      expect(payload.completeness).toBe("verified");
      expect(payload.structuredContent.completeness).toBe("verified");
      expect(chunks[0]!.payload.originalType).toBe("tool_result");
      expect(chunks[0]!.requestId).toBe("req-chunked");
    });

    it("should pass completeness through node_detail", async () => {
      const messageHandler = mockWs.on.mock.calls.find(
        (args) => args[0] === "message",
      )![1] as (msg: string) => Promise<void>;

      vi.mocked(mockProjectManager.getNodeDetail).mockResolvedValue({
        id: "ent-1",
        name: "App",
        completeness: "partial",
        partialReason: "results may be incomplete",
      });

      await messageHandler(
        JSON.stringify({
          type: "get_node_detail",
          payload: { projectPath: "/test", nodeId: "ent-1" },
          requestId: "req-detail",
        }),
      );

      const detail = mockWs.send.mock.calls
        .map((call) => JSON.parse(String(call[0])))
        .find((message) => message.type === "node_detail");
      expect(detail.payload.completeness).toBe("partial");
      expect(detail.payload.partialReason).toBe("results may be incomplete");
    });

    it("should handle unknown message type", async () => {
      const messageHandler = mockWs.on.mock.calls.find(
        (args) => args[0] === "message",
      )![1] as (msg: string) => Promise<void>;
      await messageHandler(JSON.stringify({ type: "unknown", payload: {} }));
      expect(mockWs.send).toHaveBeenCalledWith(
        expect.stringContaining("Unknown message type"),
      );
    });

    it("should return sqlite metadata for git_analyze_commit without chunking", async () => {
      const messageHandler = mockWs.on.mock.calls.find(
        (args) => args[0] === "message",
      )![1] as (msg: string) => Promise<void>;

      await messageHandler(
        JSON.stringify({
          type: "git_analyze_commit",
          payload: {
            projectPath: "/test",
            commitHash: "HEAD",
            subProject: "packages/app",
          },
          requestId: "req-git",
        }),
      );

      expect(mockProjectManager.gitAnalyzeCommit).toHaveBeenCalledWith(
        "/test",
        "HEAD",
        "packages/app",
      );
      expect(mockWs.send).toHaveBeenCalledWith(
        expect.stringContaining('"git_analyze_commit"'),
      );
      expect(mockWs.send).toHaveBeenCalledWith(
        expect.stringContaining("/test/commit.sqlite"),
      );
      expect(mockWs.send).not.toHaveBeenCalledWith(
        expect.stringContaining('"chunked_response"'),
      );
    });

    it("should handle WebSocket server error", () => {
      server.startWebSocketServer();
      const wssInstance = vi.mocked(WebSocketServer).mock.instances[0];
      const errorHandler = vi
        .mocked(wssInstance.on)
        .mock.calls.find((args) => args[0] === "error")![1] as (
        err: unknown,
      ) => void;

      errorHandler(new Error("Test error"));
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("WebSocket server error"),
      );

      const addrInUseError = new Error("Address in use");
      (addrInUseError as unknown as Record<string, unknown>).code =
        "EADDRINUSE";
      errorHandler(addrInUseError);
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("Port 3030 is already in use"),
      );
    });

    it("should handle malformed JSON in websocket", async () => {
      const messageHandler = mockWs.on.mock.calls.find(
        (args) => args[0] === "message",
      )![1] as (msg: string) => Promise<void>;
      await messageHandler("not-json");
      expect(mockWs.send).toHaveBeenCalledWith(
        expect.stringContaining("error"),
      );
    });
  });

  describe("find_entity", () => {
    it("should handle find_entity tool", async () => {
      const mockResult = {
        found: true,
        matches: [
          {
            id: "ent-1",
            kind: "component",
            name: "Sidebar",
            packageName: "app",
            filePath: "/src/Sidebar.tsx",
            line: 1,
            column: 1,
            isExported: true,
            exportNames: ["Sidebar"],
            matchTier: "exact",
            score: 100,
          },
        ],
        searched: { packages: 2, entities: 3 },
      };
      vi.mocked(mockProjectManager.searchEntities).mockResolvedValue(
        mockResult as never,
      );

      const args = {
        projectPath: "/test",
        subProject: "packages/app",
        query: "side",
        kinds: ["component"],
        limit: 3,
      };
      const result = await server.handleCallTool({ name: "find_entity", args });

      expect(mockProjectManager.searchEntities).toHaveBeenCalledWith(
        "/test",
        "side",
        {
          kinds: ["component"],
          exportsOnly: undefined,
          packageName: undefined,
          fileGlob: undefined,
          limit: 3,
          fields: undefined,
          subProject: "packages/app",
        },
      );

      const data = (result as unknown as { structuredContent: Record<string, unknown> })
        .structuredContent as Record<string, unknown>;
      expect(data.found).toBe(true);
      expect(data.matches).toHaveLength(1);
      expect((data.matches as Array<{ name: string }>)[0]!.name).toBe("Sidebar");
      expect(data.searched).toEqual({ packages: 2, entities: 3 });
    });

    it("should pass through a no-match result from find_entity", async () => {
      vi.mocked(mockProjectManager.searchEntities).mockResolvedValue({
        found: false,
        matches: [],
        searched: { packages: 1, entities: 0 },
      });

      const result = await server.handleCallTool({
        name: "find_entity",
        args: { projectPath: "/test", query: "zzqqxx" },
      });

      const data = (result as unknown as { structuredContent: Record<string, unknown> })
        .structuredContent as Record<string, unknown>;
      expect(data.found).toBe(false);
      expect(data.matches).toEqual([]);
    });
  });

  describe("Self-Termination", () => {
    it("should start exit countdown when last connection drops", async () => {
      vi.useFakeTimers();
      process.env.NODE_ENV = "production";

      server.startWebSocketServer();
      const wssInstance = vi.mocked(WebSocketServer).mock.instances[0];
      const connectionHandler = vi
        .mocked(wssInstance.on)
        .mock.calls.find((args) => args[0] === "connection")![1] as (
        ws: unknown,
      ) => void;

      const mockWs = { on: vi.fn(), send: vi.fn() };
      connectionHandler(mockWs);

      const closeHandler = mockWs.on.mock.calls.find(
        (args) => args[0] === "close",
      )![1] as () => void;
      closeHandler();

      // Countdown started
      await vi.advanceTimersByTimeAsync(10000);

      expect(mockProjectManager.closeAll).toHaveBeenCalled();
      expect(process.exit).toHaveBeenCalledWith(0);

      vi.useRealTimers();
    });
  });

  describe("coverage: tool dispatch", () => {
    it("dispatches an extension tool with the project manager", async () => {
      const handler = vi.fn().mockResolvedValue({ ok: true });
      vi.mocked(mockProjectManager.getAllExtensions).mockReturnValue([
        {
          id: "ext",
          mcpTools: [
            { name: "thing", description: "d", inputSchema: {}, handler },
          ],
        },
      ] as unknown as Extension[]);

      const result = await server.handleCallTool({
        name: "ext_thing",
        args: { value: 1 },
      });

      expect(handler).toHaveBeenCalledWith({
        value: 1,
        projectManager: mockProjectManager,
      });
      expect(
        (result as unknown as { structuredContent: Record<string, unknown> })
          .structuredContent,
      ).toEqual({ ok: true });
    });

    it("sanitizes props, strips usage locations and maps usages to definitions", async () => {
      vi.mocked(mockProjectManager.findSymbol).mockResolvedValue({
        definitions: [
          {
            name: "App",
            file: "a.ts",
            loc: { line: 1, column: 1 },
            props: [
              {
                name: "label",
                kind: "prop",
                type: "any",
                defaultValue: "x",
                props: [{ name: "nested", type: "string" }],
              },
            ],
            usages: [
              {
                name: "App",
                file: "b.ts",
                loc: { line: 3, column: 2 },
                usage_kind: "call",
              },
            ],
          },
        ],
        references: [{ name: "App", file: "barrel.ts", loc: { line: 9, column: 1 } }],
        externalUsages: [
          { name: "App", file: "ext.ts", loc: { line: 4, column: 1 } },
        ],
        completeness: "partial",
        partialReason: "index lag",
      } as unknown as Awaited<ReturnType<ProjectManager["findSymbol"]>>);

      const result = await server.handleCallTool({
        name: "get_symbol_info",
        args: {
          projectPath: "/test",
          query: "App",
          usages: true,
          fields: ["usages", "references", "externalUsages"],
        },
      });

      const data = (
        result as unknown as { structuredContent: Record<string, unknown> }
      ).structuredContent as {
        definitions: Array<{
          props: Array<Record<string, unknown>>;
          usages: Array<Record<string, unknown>>;
        }>;
        references: Array<Record<string, unknown>>;
        externalUsages: Array<Record<string, unknown>>;
        completeness: string;
        partialReason: string;
      };
      expect(data.definitions[0]!.props[0]).toEqual({
        name: "label",
        kind: "prop",
        defaultValue: "x",
        props: [{ name: "nested", type: "string" }],
      });
      expect(data.definitions[0]!.usages[0]).not.toHaveProperty("loc");
      expect(data.references).toHaveLength(1);
      expect(data.externalUsages).toHaveLength(1);
      expect(data.externalUsages[0]).not.toHaveProperty("loc");
      expect(data.completeness).toBe("partial");
      expect(data.partialReason).toBe("index lag");
    });

    it("adds a hint when get_symbol_info finds nothing", async () => {
      vi.mocked(mockProjectManager.findSymbol).mockResolvedValue({
        definitions: [],
        references: [],
      });
      const result = await server.handleCallTool({
        name: "get_symbol_info",
        args: { projectPath: "/test", query: "Ghost" },
      });
      const data = (
        result as unknown as { structuredContent: Record<string, unknown> }
      ).structuredContent;
      expect(data.hint).toContain('Symbol "Ghost" not found');
    });

    it("forwards field access and prop definition queries", async () => {
      vi.mocked(mockProjectManager.getFieldAccesses).mockResolvedValue({
        symbol: "App",
        fieldPath: "x",
        results: [],
        completeness: "partial",
      });
      vi.mocked(mockProjectManager.getPropDefinitions).mockResolvedValue({
        component: "App",
        definitions: [
          { name: "App", props: [{ name: "any", type: "any" }] },
        ],
      } as unknown as Awaited<
        ReturnType<ProjectManager["getPropDefinitions"]>
      >);

      await server.handleCallTool({
        name: "get_field_accesses",
        args: {
          projectPath: "/test",
          query: "App",
          fieldPath: "x",
          contextLines: 3,
        },
      });
      expect(mockProjectManager.getFieldAccesses).toHaveBeenCalledWith(
        "/test",
        "App",
        "x",
        undefined,
        3,
      );

      const result = await server.handleCallTool({
        name: "get_prop_definitions",
        args: { projectPath: "/test", componentName: "App" },
      });
      const data = (
        result as unknown as { structuredContent: Record<string, unknown> }
      ).structuredContent as {
        component: string;
        items: Array<{ props: Array<Record<string, unknown>> }>;
      };
      expect(data.component).toBe("App");
      expect(data.items[0]!.props).toEqual([{ name: "any" }]);
    });

    it("adds a hint when find_files has no matches", async () => {
      vi.mocked(mockProjectManager.findFiles).mockResolvedValue([]);
      const result = await server.handleCallTool({
        name: "find_files",
        args: { projectPath: "/test", pattern: "nope" },
      });
      const data = (
        result as unknown as { structuredContent: Record<string, unknown> }
      ).structuredContent;
      expect(data.hint).toContain("No files matched pattern");
    });

    it("forwards imports, workspace info, workspace search and package imports", async () => {
      vi.mocked(mockProjectManager.getFileImports).mockResolvedValue({
        Button: { localName: "Button" },
      });
      vi.mocked(mockProjectManager.getWorkspaceInfo).mockResolvedValue({
        lastRunAt: null,
        stale: false,
        isMonorepo: false,
        packages: [],
      });
      vi.mocked(mockProjectManager.searchWorkspaceSymbol).mockResolvedValue({
        found: false,
        matches: [],
        note: "none",
      });
      vi.mocked(mockProjectManager.getPackageImports).mockResolvedValue({
        file: "/src/App.tsx",
        totalImports: 0,
        imports: [],
      });

      const imports = await server.handleCallTool({
        name: "get_file_imports",
        args: { projectPath: "/test", filePath: "/src/App.tsx" },
      });
      expect(
        (imports as unknown as { structuredContent: Record<string, unknown> })
          .structuredContent,
      ).toEqual({ Button: { localName: "Button" } });

      await server.handleCallTool({
        name: "get_workspace_info",
        args: { projectPath: "/test" },
      });
      expect(mockProjectManager.getWorkspaceInfo).toHaveBeenCalledWith(
        "/test",
        undefined,
      );

      await server.handleCallTool({
        name: "search_workspace_symbol",
        args: { projectPath: "/test", symbol: "Button", packageName: "@ui" },
      });
      expect(mockProjectManager.searchWorkspaceSymbol).toHaveBeenCalledWith(
        "/test",
        "Button",
        undefined,
        "@ui",
      );

      await server.handleCallTool({
        name: "get_package_imports",
        args: { projectPath: "/test", filePath: "/src/App.tsx" },
      });
      expect(mockProjectManager.getPackageImports).toHaveBeenCalledWith(
        "/test",
        "/src/App.tsx",
        undefined,
      );
    });

    it("returns full data when requested fields do not match", async () => {
      vi.mocked(mockProjectManager.getFileImports).mockResolvedValue({
        Button: { localName: "Button" },
      });
      const result = await server.handleCallTool({
        name: "get_file_imports",
        args: {
          projectPath: "/test",
          filePath: "/src/App.tsx",
          fields: ["missing"],
        },
      });
      expect(
        (result as unknown as { structuredContent: Record<string, unknown> })
          .structuredContent,
      ).toEqual({ Button: { localName: "Button" } });
    });

    it("projects and strips ids from array results", async () => {
      vi.mocked(mockProjectManager.getFileOutline).mockResolvedValue([
        { id: "e1", name: "App", kind: "component", type: "function", line: 1 },
      ]);
      const result = await server.handleCallTool({
        name: "get_file_outline",
        args: { projectPath: "/test", filePath: "/src/App.tsx", fields: ["name"] },
      });
      expect(
        (result as unknown as { structuredContent: Record<string, unknown> })
          .structuredContent,
      ).toEqual({ items: [{ name: "App" }] });
    });

    it("strips nested ids and keeps the completeness contract", async () => {
      vi.mocked(mockProjectManager.getComponentHierarchy).mockResolvedValue({
        id: "root",
        name: "App",
        children: [{ id: "child", name: "Button", children: [] }],
        completeness: "partial",
        partialReason: "depth budget",
      } as unknown as Awaited<
        ReturnType<ProjectManager["getComponentHierarchy"]>
      >);

      const result = await server.handleCallTool({
        name: "get_component_hierarchy",
        args: {
          projectPath: "/test",
          componentName: "App",
          fields: ["name", "children"],
        },
      });
      const data = (
        result as unknown as { structuredContent: Record<string, unknown> }
      ).structuredContent as {
        name: string;
        children: Array<Record<string, unknown>>;
        completeness: string;
        partialReason: string;
      };
      expect(data.name).toBe("App");
      expect(data.children[0]).not.toHaveProperty("id");
      expect(data.completeness).toBe("partial");
      expect(data.partialReason).toBe("depth budget");
    });

    it("forwards relation and data-flow queries", async () => {
      vi.mocked(mockProjectManager.getRelations).mockResolvedValue({
        symbolId: "s1",
        symbolName: "App",
        totalOutgoing: 0,
        totalIncoming: 0,
      } as unknown as Awaited<ReturnType<ProjectManager["getRelations"]>>);
      vi.mocked(mockProjectManager.traceDataFlow).mockResolvedValue({
        component: "App",
        field: "x",
      } as unknown as Awaited<ReturnType<ProjectManager["traceDataFlow"]>>);

      await server.handleCallTool({
        name: "get_relations",
        args: { projectPath: "/test", symbolId: "s1", direction: "outgoing" },
      });
      expect(mockProjectManager.getRelations).toHaveBeenCalledWith(
        "/test",
        "s1",
        undefined,
        undefined,
        "outgoing",
      );

      await server.handleCallTool({
        name: "trace_data_flow",
        args: { projectPath: "/test", componentName: "App", fieldPath: "x" },
      });
      expect(mockProjectManager.traceDataFlow).toHaveBeenCalledWith(
        "/test",
        "App",
        "x",
        undefined,
        undefined,
      );
    });

    it("resolves a relative project path to the first open project", async () => {
      vi.mocked(mockProjectManager.getOpenProjectPaths).mockReturnValue([
        "/open-project",
      ]);
      vi.mocked(mockProjectManager.getFileImports).mockResolvedValue({});

      await server.handleCallTool({
        name: "get_file_imports",
        args: { projectPath: ".", filePath: "/src/App.tsx" },
      });

      expect(mockProjectManager.getFileImports).toHaveBeenCalledWith(
        "/open-project",
        "/src/App.tsx",
        undefined,
      );
    });

    it("lists files with their exports from the symbol index", async () => {
      const prepare = vi.fn((sql: string) => ({
        all: (arg?: string) => {
          if (sql.includes("SELECT path FROM files")) {
            return [{ path: "/src/App.tsx" }];
          }
          if (sql.includes("FROM entities e")) {
            return [
              { name: "App", kind: "component" },
              { name: "jsx@div", kind: "component" },
            ];
          }
          return arg ? [] : [];
        },
      }));
      vi.mocked(mockProjectManager.openProject).mockResolvedValue({
        projectPath: "/test",
        sqlitePath: "/test/db.sqlite",
        extensions: [],
        db: { db: { prepare } },
      } as unknown as Awaited<ReturnType<ProjectManager["openProject"]>>);

      const result = await server.handleCallTool({
        name: "list_files",
        args: { projectPath: "/test" },
      });
      const data = (
        result as unknown as { structuredContent: Record<string, unknown> }
      ).structuredContent as {
        files: Array<{ path: string; exports?: Array<{ name: string }> }>;
      };
      expect(data.files[0]!.exports).toEqual([
        { name: "App", kind: "component" },
      ]);
    });

    it("adds a hint when a directory is empty", async () => {
      vi.mocked(mockProjectManager.listDirectory).mockResolvedValue({
        directories: [],
        files: [],
      });
      const result = await server.handleCallTool({
        name: "list_directory",
        args: { projectPath: "/test", dirPath: "/empty" },
      });
      const data = (
        result as unknown as { structuredContent: Record<string, unknown> }
      ).structuredContent;
      expect(data.hint).toContain("has no indexed files");
    });

    it("forwards file mutation tools", async () => {
      vi.mocked(mockProjectManager.writeFile).mockResolvedValue(true);
      vi.mocked(mockProjectManager.replaceFileContent).mockResolvedValue(true);
      vi.mocked(mockProjectManager.multiReplaceFileContent).mockResolvedValue(
        true,
      );

      expect(
        (
          (await server.handleCallTool({
            name: "write_file",
            args: { projectPath: "/test", filePath: "a.ts", content: "x" },
          })) as unknown as { structuredContent: Record<string, unknown> }
        ).structuredContent,
      ).toEqual({ success: true });
      expect(mockProjectManager.writeFile).toHaveBeenCalledWith(
        "/test",
        "a.ts",
        "x",
      );

      await server.handleCallTool({
        name: "replace_file_content",
        args: {
          projectPath: "/test",
          filePath: "a.ts",
          oldString: "a",
          newString: "b",
        },
      });
      expect(mockProjectManager.replaceFileContent).toHaveBeenCalledWith(
        "/test",
        "a.ts",
        "a",
        "b",
      );

      await server.handleCallTool({
        name: "multi_replace_file_content",
        args: {
          projectPath: "/test",
          filePath: "a.ts",
          replacements: [{ oldString: "a", newString: "b" }],
        },
      });
      expect(mockProjectManager.multiReplaceFileContent).toHaveBeenCalledWith(
        "/test",
        "a.ts",
        [{ oldString: "a", newString: "b" }],
      );
    });
  });

  describe("coverage: websocket and lifecycle", () => {
    const wsHarness = () => {
      server.startWebSocketServer();
      const wss = vi.mocked(WebSocketServer).mock.instances[0];
      const connectionHandler = vi
        .mocked(wss.on)
        .mock.calls.find((args) => args[0] === "connection")![1] as (
        ws: unknown,
      ) => void;
      const ws = { on: vi.fn(), send: vi.fn() };
      connectionHandler(ws);
      const messageHandler = ws.on.mock.calls.find(
        (args) => args[0] === "message",
      )![1] as (message: string) => Promise<void>;
      return { wss, ws, messageHandler };
    };

    const sentMessages = (ws: { send: ReturnType<typeof vi.fn> }) =>
      ws.send.mock.calls.map(
        (call) => JSON.parse(String(call[0])) as Record<string, unknown>,
      );

    it("returns tool results through the MCP call handler", async () => {
      vi.mocked(mockProjectManager.findSymbol).mockResolvedValue({
        definitions: [],
        references: [],
      });
      const callToolHandler = vi
        .mocked((server as unknown as { mcpServer: Server }).mcpServer)
        .setRequestHandler.mock.calls.find(
          (args) => args[0] === CallToolRequestSchema,
        )![1] as (req: {
        params: { name: string; arguments: Record<string, unknown> };
      }) => Promise<{ isError?: boolean }>;

      const result = await callToolHandler({
        params: {
          name: "get_symbol_info",
          arguments: { projectPath: "/test", query: "Ghost" },
        },
      });
      expect(result.isError).toBeUndefined();
    });

    it("skips the exit countdown in development mode", async () => {
      vi.useFakeTimers();
      process.env.NODE_ENV = "development";
      try {
        const { wss, ws } = wsHarness();
        const closeHandler = ws.on.mock.calls.find(
          (args) => args[0] === "close",
        )![1] as () => void;
        closeHandler();
        await vi.advanceTimersByTimeAsync(20000);
        expect(process.exit).not.toHaveBeenCalled();
        expect(wss).toBeDefined();
      } finally {
        vi.useRealTimers();
        delete process.env.NODE_ENV;
      }
    });

    it("answers project status, config, icon and git messages", async () => {
      const { ws, messageHandler } = wsHarness();
      vi.mocked(mockProjectManager.checkProjectStatus).mockResolvedValue({
        hasConfig: false,
        isMonorepo: false,
        projectType: "unknown",
        config: null,
        subProjects: [],
      });
      vi.mocked(mockProjectManager.saveProjectConfig).mockResolvedValue(true);
      vi.mocked(mockProjectManager.getProjectIcon).mockResolvedValue(
        "data:image/png;base64,xx",
      );
      vi.mocked(mockProjectManager.gitStatus).mockResolvedValue({
        current: "main",
        tracking: null,
        detached: false,
        files: [],
        staged: [],
      });
      vi.mocked(mockProjectManager.gitLog).mockResolvedValue([]);
      vi.mocked(mockProjectManager.gitDiff).mockResolvedValue([]);

      const requests = [
        { type: "check_project_status", payload: { projectPath: "/test" } },
        {
          type: "save_project_config",
          payload: { projectPath: "/test", config: { ignorePatterns: [] } },
        },
        { type: "get_project_icon", payload: { projectPath: "/test" } },
        { type: "git_status", payload: { projectPath: "/test" } },
        {
          type: "git_log",
          payload: { projectPath: "/test", options: { limit: 2 } },
        },
        {
          type: "git_diff",
          payload: { projectPath: "/test", options: { staged: true } },
        },
      ];
      for (const request of requests) {
        await messageHandler(
          JSON.stringify({ ...request, requestId: request.type }),
        );
      }

      expect(sentMessages(ws).map((m) => m["type"])).toEqual([
        "project_status",
        "config_saved",
        "project_icon",
        "git_status_data",
        "git_log_data",
        "git_diff_data",
      ]);
      expect(mockProjectManager.gitLog).toHaveBeenCalledWith("/test", {
        limit: 2,
      });
      expect(mockProjectManager.gitDiff).toHaveBeenCalledWith("/test", {
        staged: true,
      });
    });

    it("ignores chunked_response messages from clients", async () => {
      const { ws, messageHandler } = wsHarness();
      await messageHandler(
        JSON.stringify({ type: "chunked_response", payload: {} }),
      );
      expect(ws.send).not.toHaveBeenCalled();
    });

    it("connects MCP and counts down after the transport closes", async () => {
      vi.useFakeTimers();
      process.env.NODE_ENV = "production";
      const mcp = (
        server as unknown as {
          mcpServer: {
            connect: ReturnType<typeof vi.fn>;
            close: ReturnType<typeof vi.fn>;
          };
        }
      ).mcpServer;
      mcp.connect.mockResolvedValue(undefined);
      const transport = {
        onclose: undefined as (() => void) | undefined,
      } as unknown as Parameters<BackendServer["startMcpServer"]>[0];

      try {
        await server.startMcpServer(transport);
        expect(mcp.connect).toHaveBeenCalledWith(transport);

        transport.onclose!();
        await vi.advanceTimersByTimeAsync(10000);

        expect(mockProjectManager.closeAll).toHaveBeenCalled();
        expect(process.exit).toHaveBeenCalledWith(0);
      } finally {
        vi.useRealTimers();
        delete process.env.NODE_ENV;
      }
    });

    it("cancels the exit countdown when a connection returns", async () => {
      vi.useFakeTimers();
      process.env.NODE_ENV = "production";
      try {
        const { wss, ws } = wsHarness();
        const connectionHandler = vi
          .mocked(wss.on)
          .mock.calls.find((args) => args[0] === "connection")![1] as (
          socket: unknown,
        ) => void;
        const closeHandler = ws.on.mock.calls.find(
          (args) => args[0] === "close",
        )![1] as () => void;
        closeHandler();
        connectionHandler(ws);

        expect(console.error).toHaveBeenCalledWith(
          "Connection restored. Cancelling exit countdown.",
        );
        await vi.advanceTimersByTimeAsync(10000);
        expect(process.exit).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        delete process.env.NODE_ENV;
      }
    });

    it("closes the websocket server and MCP transport on stop", async () => {
      const { wss } = wsHarness();
      vi.mocked(wss.close).mockImplementation(((cb?: () => void) => {
        cb?.();
      }) as never);
      const mcp = (
        server as unknown as {
          mcpServer: { close: ReturnType<typeof vi.fn> };
        }
      ).mcpServer;
      mcp.close.mockResolvedValue(undefined);

      await server.stop();

      expect(wss.close).toHaveBeenCalled();
      expect(mcp.close).toHaveBeenCalled();
    });

    it("logs and survives a websocket server construction failure", () => {
      vi.mocked(WebSocketServer).mockImplementationOnce(
        function () {
          throw new Error("bind failed");
        } as unknown as typeof WebSocketServer,
      );
      server.startWebSocketServer();
      expect(console.error).toHaveBeenCalledWith(
        "Failed to start WebSocket server: bind failed",
      );
    });
  });
});
