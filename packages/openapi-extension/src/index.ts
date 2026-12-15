import type { Extension, RouteScanner } from "@nexiq/extension-sdk";
import { OpenApiScanner } from "./scanner.js";
import { getEndpointsTool } from "./tools.js";

const openApiScanner: RouteScanner = new OpenApiScanner();

export const openapiExtension: Extension = {
  id: "openapi-extension",
  routeScanner: openApiScanner,
  mcpTools: [getEndpointsTool],
};

export default openapiExtension;
