import type { Extension, RouteScanner } from "@nexiq/extension-sdk";
import { TanstackScanner } from "./scanner.js";
import { getRoutesTool } from "./tools.js";

const tanstackScanner: RouteScanner = new TanstackScanner();

export const tanstackExtension: Extension = {
  id: "tanstack-extension",
  routeScanner: tanstackScanner,
  mcpTools: [getRoutesTool],
};

export default tanstackExtension;
