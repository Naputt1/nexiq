# React Map Extensions Guide

Extensions allow you to add custom graph tasks, UI sections, and MCP tools to `nexiq`.

## Creating an Extension

1. Create a new package depending on `@nexiq/extension-sdk` and `@nexiq/shared`.
2. Define an `Extension` object:

```typescript
import { Extension } from "@nexiq/extension-sdk";

const myExtension: Extension = {
  id: "my-custom-extension",
  mcpTools: [
    {
      name: "my_tool",
      description: "Does something cool",
      inputSchema: { type: "object", properties: { ... } },
      handler: async (args) => { ... }
    }
  ],
  viewTasks: {
    component: [ ... ]
  }
};

export default myExtension;
```

3. Build and publish your extension (e.g., to NPM or GitHub Packages).

## Installing an Extension

To use an extension in a project:

1. Install the extension in your target project:

   ```bash
   npm install @nexiq/my-custom-extension
   ```

2. Add the extension to your `nexiq.config.json` in the project root:
   ```json
   {
     "extensions": ["@nexiq/my-custom-extension"]
   }
   ```

## Loading Extensions in the UI

The `nexiq-ui` application can load bundled extensions. To add an extension to your local UI build:

1. Install it in the UI repository:

   ```bash
   pnpm add @nexiq/my-custom-extension
   ```

2. Register it in `src/views/tasks/all-tasks.ts`:

   ```typescript
   import myExtension from "@nexiq/my-custom-extension";

   export const allExtensions = [
     // ...
     myExtension,
   ];
   ```

3. Rebuild the UI.

## Runtime Loading (Experimental)

The server automatically loads extensions from the project's `node_modules` to provide MCP tools. Future versions of the UI will support dynamic runtime loading of extension UI components via the WebSocket connection.

## Route Scanner Extensions

Route scanner extensions persist framework router data into the project cache
database after every analysis (and after watched files are re-analyzed), so
routes survive incremental analysis and are aggregated with the rest of the
graph data.

The monorepo ships three scanner extensions, one per router framework:

| Extension | Detects | Route conventions |
|---|---|---|
| `@nexiq/react-router-extension` | `react-router` (or `react-router-dom`) in the manifest | v6/v7 `<Routes>/<Route>` trees and data routers (`createBrowserRouter`, `createHashRouter`, `useRoutes`), plus v5 `<Switch>` trees (flat page rows, `exact`/`strict` ignored), including `<Link>`, `<Navigate>`, and `useNavigate` link extraction |
| `@nexiq/nextjs-extension` | `next` in the manifest and an `app/` directory | App Router special files (`page`, `layout`, `loading`, `error`, `not-found`, `template`, `route`, `default`), `[param]`/`[...param]`/`[[...param]]` segments, `(group)` and `@slot` directories (excluded from URLs), layout-tree parenting, `next/link`/`useRouter`/`redirect` link extraction |
| `@nexiq/tanstack-extension` | `@tanstack/react-router` in the manifest, with a `src/routes/` directory or code-based route factories | File-based routes (`__root.tsx`, `index.tsx`, `$param` segments stored as `:param`, `_pathless` underscore layouts, directory `route.tsx` layouts, lazy-file merges) **and** code-based `createRootRoute`/`createRoute` trees (relative child-path joins, parent resolution via `getParentRoute`); `Link`/`useNavigate` link extraction across the whole project, not just route files |

To use one, install it in the analyzed project (or rely on the workspace link
inside this monorepo) and list it in `nexiq.config.json`:

```json
{
  "extensions": ["@nexiq/react-router-extension"]
}
```

Detection is intentional about being strict: a scanner reports `supported()`
false when the project clearly does not use its framework (for example
TanStack without `@tanstack/react-router` in the manifest), so an unsupported
project yields zero route rows rather than silent misreads. React Router
accepts both v5 (`<Switch>`) and v6/v7 syntax from the same manifest.

The scanner contract (`RouteScanner` from `@nexiq/extension-sdk`) is small:

```typescript
interface RouteScanner {
  id: string;          // e.g. "react-router"
  framework: string;   // row value in the routes table
  supported?(context: RouteScanContext): boolean;
  scan(context: RouteScanContext): void | Promise<void>;
}
```

`RouteScanContext` hands the scanner a read/write handle on the project's cache
database (per workspace package in monorepo mode), the project root, and the
analysis paths. Scanners write the `routes` and `route_links` tables (schema in
`@nexiq/shared`'s `RouteRow`/`RouteLinkRow` types; create them with
`initRouteTables`, refresh idempotently with `refreshRouteTables` — both
exported from `@nexiq/extension-sdk`). Rows use deterministic ids prefixed per
framework (`rr:`, `nx:`, `tsr:`) so extensions can coexist: each scanner only
deletes rows in its own id prefix.

Every built-in scanner also registers a `<extension-id>_get_routes` MCP tool
(`react-router-extension_get_routes`, `nextjs-extension_get_routes`,
`tanstack-extension_get_routes`) that returns `{ routes, route_links, total,
link_total }` for an opened project, with an optional `subProject` argument for
workspace packages.

To render routes for humans, `@nexiq/route-view-extension` contributes a graph
view task (view type `router`): one node per route, `route-group` combos for
layout nesting, and route-link edges labeled by link type with file/line
metadata. List it in `nexiq.config.json` alongside the scanner:

```json
{
  "extensions": ["@nexiq/react-router-extension", "@nexiq/route-view-extension"]
}
```
