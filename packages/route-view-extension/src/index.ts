import type { Extension } from "@nexiq/extension-sdk";
import { routeTask } from "./routeTask.js";

export * from "./routeTask.js";

export const routeViewExtension: Extension = {
  id: "route-view",
  nodeTypes: {
    route: { color: "#F97316", radius: 18 },
  },
  viewTasks: {
    router: [routeTask],
  },
};

export default routeViewExtension;
