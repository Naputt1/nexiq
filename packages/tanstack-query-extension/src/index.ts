import type { Extension } from "@nexiq/extension-sdk";
import { TanStackQueryScanner, getEndpointsTool } from "./scanner.js";

const extension: Extension = {
  id: "tanstack-query",
  routeScanner: new TanStackQueryScanner(),
  mcpTools: [getEndpointsTool],
};

export default extension;
