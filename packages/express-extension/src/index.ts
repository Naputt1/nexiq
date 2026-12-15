import type { Extension, RouteScanner } from "@nexiq/extension-sdk";
import { ExpressScanner } from "./scanner.js";
import { getEndpointsTool } from "./tools.js";

const expressScanner: RouteScanner = new ExpressScanner();

export const expressExtension: Extension = {
  id: "express-extension",
  routeScanner: expressScanner,
  mcpTools: [getEndpointsTool],
};

export default expressExtension;
