import type { Extension, RouteScanner } from "@nexiq/extension-sdk";
import { NextjsScanner } from "./scanner.js";
import { getEndpointsTool, getRoutesTool } from "./tools.js";

const nextjsScanner: RouteScanner = new NextjsScanner();

export const nextjsExtension: Extension = {
  id: "nextjs-extension",
  routeScanner: nextjsScanner,
  mcpTools: [getRoutesTool, getEndpointsTool],
};

export default nextjsExtension;
