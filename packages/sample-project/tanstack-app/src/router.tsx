import type { ComponentType } from "react";
import RootLayout from "./routes/__root.tsx";
import Home from "./routes/index.tsx";
import About from "./routes/about.tsx";
import Post from "./routes/posts/$postId.tsx";
import PathlessLayout from "./routes/_pathless.tsx";
import Login from "./routes/_pathless/login.tsx";
import DashboardLayout from "./routes/dashboard/route.tsx";
import DashboardIndex from "./routes/dashboard/index.tsx";
import Settings from "./routes/dashboard/settings.tsx";

/**
 * Fixture route manifest for the TanStack file-based routes in `src/routes/`.
 *
 * The scanner reads route structure from the file tree itself, so this entry
 * module deliberately avoids `createRouter`/`createFileRoute`: TanStack's
 * typed file-route API requires generated `routeTree.gen.ts` types that a
 * plain-tsc fixture cannot provide. Each file-route component is instead
 * listed here as plain data.
 */
export interface FixtureRoute {
  path: string;
  component: ComponentType;
}

export const routes: FixtureRoute[] = [
  { path: "/", component: RootLayout },
  { path: "/", component: Home },
  { path: "/about", component: About },
  { path: "/posts/:postId", component: Post },
  { path: "/", component: PathlessLayout },
  { path: "/login", component: Login },
  { path: "/dashboard", component: DashboardLayout },
  { path: "/dashboard", component: DashboardIndex },
  { path: "/dashboard/settings", component: Settings },
];
