import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { BackendServer } from "./server.js";
import { ProjectManager } from "./projectManager.js";

vi.mock("ws");
vi.mock("@modelcontextprotocol/sdk/server/index.js");
vi.mock("@modelcontextprotocol/sdk/server/stdio.js");
vi.mock("./projectManager.js");

describe("find_unused_exports MCP tool", () => {
  let server: BackendServer;
  let mockProjectManager: ProjectManager;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockProjectManager = new ProjectManager();
    vi.mocked(mockProjectManager.getAllExtensions).mockReturnValue([]);
    server = new BackendServer(mockProjectManager, 3030);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const toolsHandler = () =>
    vi
      .mocked((server as unknown as { mcpServer: Server }).mcpServer)
      .setRequestHandler.mock.calls.find(
        (call) => call[0] === ListToolsRequestSchema,
      )![1] as () => Promise<{
      tools: Array<{
        name: string;
        description: string;
        inputSchema: {
          properties: Record<string, unknown>;
          required?: string[];
        };
      }>;
    }>;

  it("registers the tool with its input schema", async () => {
    const { tools } = await toolsHandler()();
    const tool = tools.find((candidate) => candidate.name === "find_unused_exports");

    expect(tool).toBeDefined();
    expect(tool!.description).toContain("candidate");
    expect(tool!.description).toContain("grep_search");
    expect(tool!.inputSchema.required).toEqual(["projectPath"]);
    expect(tool!.inputSchema.properties).toMatchObject({
      packageName: { type: "string" },
      includeFiles: { type: "boolean" },
      includeTypes: { type: "boolean" },
      limit: { type: "number" },
      exclude: { type: "array" },
    });
  });

  it("dispatches to ProjectManager.findUnusedExports", async () => {
    const expected = {
      candidates: [
        {
          exportName: "Orphan",
          symbolId: "ent:1",
          kind: "function",
          file: "/src/orphan.ts",
          line: 3,
          packageName: "app",
          confidence: "high" as const,
          reason: "No incoming graph relations or usage references for this export.",
          evidence: {
            declarationSite: {
              file: "/src/orphan.ts",
              line: 3,
              column: 0,
              kind: "function",
              name: "Orphan",
            },
            usagesSearched: {
              scope: "app",
              relationsChecked: 0,
              filesSearched: 1,
            },
          },
        },
      ],
      total: 1,
      truncated: false,
      completeness: "partial" as const,
      partialReason: "verify with grep_search",
    };
    vi.mocked(mockProjectManager.findUnusedExports).mockResolvedValue(expected);

    const result = await server.handleCallTool({
      name: "find_unused_exports",
      args: {
        projectPath: "/test",
        packageName: "app",
        includeFiles: true,
        includeTypes: false,
        limit: 5,
        exclude: ["**/legacy/**"],
      },
    });

    expect(mockProjectManager.findUnusedExports).toHaveBeenCalledWith("/test", {
      packageName: "app",
      includeFiles: true,
      includeTypes: false,
      limit: 5,
      exclude: ["**/legacy/**"],
    });
    const structured = (
      result as unknown as { structuredContent: Record<string, unknown> }
    ).structuredContent;
    expect(structured.total).toBe(1);
    expect(structured.candidates).toEqual(expected.candidates);
  });

  it("returns an MCP error result when the handler throws", async () => {
    vi.mocked(mockProjectManager.findUnusedExports).mockRejectedValue(
      new Error("database unavailable"),
    );
    const callToolHandler = vi
      .mocked((server as unknown as { mcpServer: Server }).mcpServer)
      .setRequestHandler.mock.calls.find(
        (call) => call[0] === CallToolRequestSchema,
      )![1] as (request: {
      params: { name: string; arguments: Record<string, unknown> };
    }) => Promise<{ isError: boolean; content: Array<{ text: string }> }>;

    const result = await callToolHandler({
      params: {
        name: "find_unused_exports",
        arguments: { projectPath: "/test" },
      },
    });

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe("database unavailable");
  });
});
