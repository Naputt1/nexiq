import type { Extension } from "@nexiq/extension-sdk";
import { TrpcScanner } from "./scanner.js";
import { getEndpointsTool } from "./tools.js";

const extension: Extension = {
  id: "trpc",
  routeScanner: new TrpcScanner(),
  mcpTools: [getEndpointsTool],
};

export default extension;
