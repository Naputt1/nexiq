import type { MCPTool } from "@nexiq/extension-sdk";
import { createGetStoreFlowTool } from "@nexiq/extension-sdk";

export const getStoreFlowTool: MCPTool = createGetStoreFlowTool(
  "Return external-store contracts (Zustand / Redux Toolkit / Jotai / legacy Redux) that the store-extension scanner persisted for the analyzed project, with the components/hooks reading from and writing to each store. This covers global stores only, not component-local React state. Call open_project on the project first.",
);
