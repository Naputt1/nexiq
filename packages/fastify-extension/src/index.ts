import type { Extension, RouteScanner } from "@nexiq/extension-sdk";
import { FastifyScanner } from "./scanner.js";
import { getEndpointsTool } from "./tools.js";

const fastifyScanner: RouteScanner = new FastifyScanner();

export const fastifyExtension: Extension = {
  id: "fastify-extension",
  routeScanner: fastifyScanner,
  mcpTools: [getEndpointsTool],
};

export default fastifyExtension;
