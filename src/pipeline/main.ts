// Starts the pipeline MCP server on stdio.
// AUTOPILOT_STATE_DB sets the state database path (default: runs/state.db).

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { createPipelineServer } from "./server.ts";
import { RunStore } from "./store.ts";

const store = new RunStore(process.env["AUTOPILOT_STATE_DB"] ?? "runs/state.db");
const server = createPipelineServer(store);

const shutdown = async (): Promise<void> => {
  await server.close();
  store.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

await server.connect(new StdioServerTransport());
