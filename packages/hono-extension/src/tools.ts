import type { MCPTool } from "@nexiq/extension-sdk";
import { createGetEndpointsTool } from "@nexiq/extension-sdk";

export const getEndpointsTool: MCPTool = createGetEndpointsTool(
  "Return normalized HTTP endpoint contracts (Hono verb registrations rewritten to fully mounted paths) that the hono-extension scanner persisted for the analyzed project, pair-matched against consumers. Call open_project on the project first.",
);
