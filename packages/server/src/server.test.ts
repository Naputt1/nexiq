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

    it("should handle get_change_impact tool", async () => {
      const mockResult = {
        seed: {
          symbolId: "sym-button",
          entityId: "ent-button",
          sourceIndex: 0,
          name: "Button",
          kind: "component",
          file: "/src/Button.tsx",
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
});
