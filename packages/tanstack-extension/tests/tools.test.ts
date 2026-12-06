import { describe, expect, it, vi } from "vitest";
import { getRoutesTool } from "../src/tools.js";
import type { MCPToolHandlerArgs } from "@nexiq/extension-sdk";
import type { DatabaseData, RouteRow } from "@nexiq/shared";

const routeRow: RouteRow = {
  id: "tsr:/src/routes/index.tsx",
  framework: "tanstack",
  path_pattern: "/",
  route_type: "page",
  route_kind: "static",
  file_path: "/src/routes/index.tsx",
  component_symbol_id: "abc123",
  parent_route_id: "tsr:/src/routes/__root.tsx",
  params: null,
  priority: 0,
  data_json: null,
};

function makeArgs(
  overrides: Partial<MCPToolHandlerArgs> = {},
): MCPToolHandlerArgs {
  return {
    projectPath: "/proj",
    projectManager: {
      getDatabaseData: vi.fn(async () =>
        ({
          routes: [routeRow],
          route_links: [],
        }) satisfies Partial<DatabaseData> as DatabaseData,
      ),
    },
    ...overrides,
  };
}

describe("getRoutesTool", () => {
  it("returns routes and route_links from the project database", async () => {
    const result = (await getRoutesTool.handler(makeArgs())) as {
      routes: RouteRow[];
      route_links: unknown[];
      total: number;
      link_total: number;
    };
    expect(result.routes).toEqual([routeRow]);
    expect(result.route_links).toEqual([]);
    expect(result.total).toBe(1);
    expect(result.link_total).toBe(0);
  });

  it("defaults missing routes/route_links arrays to empty", async () => {
    const result = (await getRoutesTool.handler(makeArgs())) as {
      total: number;
    };
    expect(result.total).toBe(1);
    const empty = (await getRoutesTool.handler(
      makeArgs({
        projectManager: { getDatabaseData: vi.fn(async () => ({})) },
      }),
    )) as { routes: unknown[]; route_links: unknown[]; total: number };
    expect(empty.routes).toEqual([]);
    expect(empty.route_links).toEqual([]);
    expect(empty.total).toBe(0);
  });

  it("throws without a projectPath", async () => {
    await expect(getRoutesTool.handler({ projectManager: {} })).rejects.toThrow(
      "projectPath is required",
    );
  });

  it("throws with a non-string projectPath", async () => {
    await expect(
      getRoutesTool.handler(makeArgs({ projectPath: 42 })),
    ).rejects.toThrow("projectPath is required");
  });

  it("throws when the server did not inject a projectManager", async () => {
    await expect(
      getRoutesTool.handler({ projectPath: "/proj" }),
    ).rejects.toThrow("projectManager missing");
  });

  it("throws when projectManager has no getDatabaseData", async () => {
    await expect(
      getRoutesTool.handler(makeArgs({ projectManager: {} })),
    ).rejects.toThrow("projectManager missing");
  });

  it("propagates database read errors", async () => {
    await expect(
      getRoutesTool.handler(
        makeArgs({
          projectManager: {
            getDatabaseData: vi.fn(async () => {
              throw new Error("project not open");
            }),
          },
        }),
      ),
    ).rejects.toThrow("project not open");
  });

  it("is registered with the expected name and schema", () => {
    expect(getRoutesTool.name).toBe("get_routes");
    expect(getRoutesTool.description).toContain("TanStack Router");
    expect(getRoutesTool.inputSchema.required).toEqual(["projectPath"]);
  });
});
