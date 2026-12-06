import type { Extension, RouteScanner } from "@nexiq/extension-sdk";
import { ReactRouterScanner } from "./scanner.js";

const reactRouterScanner: RouteScanner = new ReactRouterScanner();

export const reactRouterExtension: Extension = {
  id: "react-router-extension",
  routeScanner: reactRouterScanner,
};

export default reactRouterExtension;
