import type { MCPTool } from "@nexiq/extension-sdk";
import { createGetRoutesTool } from "@nexiq/extension-sdk";

export const getRoutesTool: MCPTool = createGetRoutesTool(
  "Return the React Router routes and route links (from <Link>/<Navigate>/useNavigate usage) that the react-router-extension scanner persisted for the analyzed project. Call open_project on the project first.",
);
