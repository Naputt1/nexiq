import type { MCPTool, MCPToolHandlerArgs } from "@nexiq/extension-sdk";
import type {
  DatabaseData,
  RouteLinkRow,
  RouteRow,
} from "@nexiq/shared";

/**
 * Minimal surface of the server's ProjectManager the tool relies on.
 * The server injects itself as `projectManager` (typed unknown in the SDK)
 * when dispatching extension MCP tools.
 */
interface ProjectManagerLike {
  getDatabaseData(projectPath: string): Promise<DatabaseData>;
}

function getProjectManager(args: MCPToolHandlerArgs): ProjectManagerLike {
  const pm = args.projectManager as ProjectManagerLike | undefined;
  if (!pm || typeof pm.getDatabaseData !== "function") {
    throw new Error(
      "get_routes requires an open nexiq project (projectManager missing from tool arguments)",
    );
  }
  return pm;
}

function requireProjectPath(args: MCPToolHandlerArgs): string {
  const projectPath = args.projectPath;
  if (typeof projectPath !== "string" || projectPath.length === 0) {
    throw new Error("projectPath is required and must be a non-empty string");
  }
  return projectPath;
}

export const getRoutesTool: MCPTool = {
  name: "get_routes",
  description:
    "Return the React Router routes and route links (from <Link>/<Navigate>/useNavigate usage) that the react-router-extension scanner persisted for the analyzed project. Call open_project on the project first.",
  inputSchema: {
    type: "object",
    properties: {
      projectPath: {
        type: "string",
        description: "Absolute path of the analyzed project (as passed to open_project).",
      },
    },
    required: ["projectPath"],
    additionalProperties: false,
  },
  handler: async (args) => {
    const projectPath = requireProjectPath(args);
    const pm = getProjectManager(args);
    const data = await pm.getDatabaseData(projectPath);
    const routes: RouteRow[] = data.routes ?? [];
    const routeLinks: RouteLinkRow[] = data.route_links ?? [];
    return {
      routes,
      route_links: routeLinks,
      total: routes.length,
      link_total: routeLinks.length,
    };
  },
};
