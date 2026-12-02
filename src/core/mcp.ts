// The agent tools, generated from the command list: one tool per command an agent may give.
// Built on the protocol-level server so that the core, not the SDK, checks the input and
// words a refusal. Owns the MCP envelope only.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";

import { Refusal, type Core, type Who } from "./core.ts";

/** One MCP server over the core, for one session; events name the client that connected. */
export function coreMcpServer(core: Core): Server {
  const server = new Server({ name: "otium-core", version: "0.1.0" }, { capabilities: { tools: {} } });
  const who = (): Who => `agent:${server.getClientVersion()?.name?.trim().slice(0, 80) || "unnamed"}`;
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: core.commands(who()).map((c) => ({
      name: c.name,
      title: c.title,
      description: c.description,
      inputSchema: c.input as Tool["inputSchema"],
      outputSchema: c.output as Tool["outputSchema"],
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const data = await core.give(params.name, params.arguments, who());
      return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return { content: [{ type: "text", text: error.message }], isError: true };
    }
  });
  return server;
}
