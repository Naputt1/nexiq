import type { Extension, RouteScanner } from "@nexiq/extension-sdk";
import { HonoScanner } from "./scanner.js";
import { getEndpointsTool } from "./tools.js";

const honoScanner: RouteScanner = new HonoScanner();

export const honoExtension: Extension = {
  id: "hono-extension",
  routeScanner: honoScanner,
  mcpTools: [getEndpointsTool],
};

export default honoExtension;
