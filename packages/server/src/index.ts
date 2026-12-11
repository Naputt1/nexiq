import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ProjectManager } from "./projectManager.js";
import { BackendServer } from "./server.js";

export { ProjectManager, BackendServer };
export {
  getFileTraceSummary,
  resetFileTrace,
  writeFileTrace,
} from "./fileTrace.js";

// If this file is run directly (e.g., pnpm start)
if (import.meta.url === `file://${process.argv[1]}`) {
  process.on("uncaughtException", (err) => {
    console.error("UNCAUGHT EXCEPTION:", err);
    console.error("Stack:", err.stack);
    process.exit(1);
  });

  process.on("unhandledRejection", (reason) => {
    console.error("UNHANDLED REJECTION:", reason);
    process.exit(1);
  });

  const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 3030;
  const projectManager = new ProjectManager();
  const server = new BackendServer(projectManager, port);

  const main = async () => {
    const transport = new StdioServerTransport();
    server.startWebSocketServer();
    await server.startMcpServer(transport);
  };

  main().catch((error: unknown) => {
    console.error("Fatal error in main():", error);
    process.exit(1);
  });

  let shuttingDown = false;
  const cleanupAndExit = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("Shutting down backend server...");
    // Force exit after 1 second if closeAll hangs or workers are still running
    setTimeout(() => {
      console.error("Force exiting after timeout");
      process.exit(0);
    }, 1000).unref();
    
    try {
      await projectManager.closeAll();
    } catch (err) {
      console.error("Error during cleanup:", err);
    }
    process.exit(0);
  };

  process.on("SIGINT", cleanupAndExit);
  process.on("SIGTERM", cleanupAndExit);

  // A closed stdio pipe means the MCP host is gone; do not linger as an orphan.
  process.stdin.on("end", () => void cleanupAndExit());
  process.stdin.on("close", () => void cleanupAndExit());

  // If spawned with an IPC channel, exit when the parent process disconnects
  if (process.send) {
    process.on("disconnect", () => {
      console.log("Parent process disconnected, exiting...");
      cleanupAndExit();
    });
  }
}
