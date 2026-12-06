import type { Extension, RouteScanner } from "@nexiq/extension-sdk";
import { ReactRouterScanner } from "./scanner.js";
import { getRoutesTool } from "./tools.js";

const reactRouterScanner: RouteScanner = new ReactRouterScanner();

export const reactRouterExtension: Extension = {
  id: "react-router-extension",
  routeScanner: reactRouterScanner,
  mcpTools: [getRoutesTool],
};

export default reactRouterExtension;
