import type { MCPTool } from "@nexiq/extension-sdk";
import { createGetEndpointsTool } from "@nexiq/extension-sdk";

export const getEndpointsTool: MCPTool = createGetEndpointsTool(
  "Return normalized HTTP endpoint contracts persisted for the analyzed project, including OpenAPI/Swagger operations read by the openapi-extension scanner, pair-matched against code consumers. Call open_project on the project first.",
);
