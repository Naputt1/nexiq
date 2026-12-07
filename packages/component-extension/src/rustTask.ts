import { createRequire } from "node:module";
import type { GraphViewTask, TaskContext } from "@nexiq/extension-sdk";

const require = createRequire(import.meta.url);
const { runComponentTaskSqlite } = require("../index.cjs");

function runNativeTask(context: TaskContext): Uint8Array | undefined {
  const napiContext = {
    projectRoot: context.projectRoot || "",
    viewType: context.viewType || "component",
    cacheDbPath: context.cacheDbPath,
    sourceDbPath: context.sourceDbPath,
    sqliteBuffer: context.sqliteBuffer,
    lazy: context.lazy,
    expandedIds: context.expandedIds,
    analysisPaths: context.analysisPaths,
  };

  // This calls into rust lib.rs > run_component_task_sqlite
  const resultBuffer = runComponentTaskSqlite(napiContext);

  // Update the in-memory DB with the modified buffer from Rust
  if (resultBuffer) {
    return resultBuffer;
  }
}

export const componentTask: GraphViewTask = {
  id: "component-structure",
  priority: 10,
  runSqlite: (context: TaskContext) => {
    if (!context.db) return;
    return runNativeTask(context);
  },
  runLazySqlite: (context: TaskContext) => {
    if (!context.db) return;
    return runNativeTask(context);
  },
};

export const componentRustTask = componentTask;
