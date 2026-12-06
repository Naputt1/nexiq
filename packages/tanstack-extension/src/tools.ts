import type { MCPTool } from "@nexiq/extension-sdk";
import { createGetRoutesTool } from "@nexiq/extension-sdk";

export const getRoutesTool: MCPTool = createGetRoutesTool(
  "Return the TanStack Router file-based routes and route links (from <Link>/useNavigate usage) that the tanstack-extension scanner persisted for the analyzed project. Call open_project on the project first.",
);
