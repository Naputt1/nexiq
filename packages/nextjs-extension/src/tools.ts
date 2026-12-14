import type { MCPTool } from "@nexiq/extension-sdk";
import {
  createGetEndpointsTool,
  createGetRoutesTool,
} from "@nexiq/extension-sdk";

export const getRoutesTool: MCPTool = createGetRoutesTool(
  "Return the Next.js App Router routes (page, layout, loading, error, not-found, template, route handler and parallel default files) that the nextjs-extension scanner persisted for the analyzed project. Call open_project on the project first.",
);

export const getEndpointsTool: MCPTool = createGetEndpointsTool(
  "Return normalized HTTP endpoint contracts (one provider per exported verb of each Next.js route.ts handler) that the nextjs-extension scanner persisted for the analyzed project, pair-matched against consumers. Call open_project on the project first.",
);
