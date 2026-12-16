import type { Extension, RouteScanner } from "@nexiq/extension-sdk";
import { StoreScanner } from "./scanner.js";
import { getStoreFlowTool } from "./tools.js";

const storeScanner: RouteScanner = new StoreScanner();

export const storeExtension: Extension = {
  id: "store-extension",
  routeScanner: storeScanner,
  mcpTools: [getStoreFlowTool],
};

export default storeExtension;
