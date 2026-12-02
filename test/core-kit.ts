// Drives the new core through its three surfaces as their users do: the agent tools over MCP
// on the real pipeline server, the dashboard's HTTP API on the real review process and
// `otium core` on the real CLI, all over one user data directory.

import { execFile } from "node:child_process";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { PipelineHarness } from "./harness.ts";
import { startReviewUi } from "./review-kit.ts";

const CLI = new URL("../src/cli/main.ts", import.meta.url).pathname;
export const AGENT = "core-test-agent";

export interface Answer {
  /** The refusal message, or null when the command was carried out. */
  refused: string | null;
  data: Record<string, any>;
}

export interface Described {
  name: string;
  input: Record<string, unknown>;
}

export interface Surface {
  name: "mcp" | "http" | "cli";
  commands(): Promise<Described[]>;
  give(command: string, input?: Record<string, unknown>): Promise<Answer>;
}

export async function startCore(t: TestContext): Promise<{ mcp: Surface; http: Surface; cli: Surface; all: Surface[] }> {
  const pipeline = new PipelineHarness({}, { transport: "http" });
  const data = join(pipeline.dir, "data");
  const env = { AUTOPILOT_DATA: data, AUTOPILOT_ENV_FILE: join(pipeline.dir, "autopilot.env") };
  pipeline.env = env;
  t.after(() => pipeline.dispose());
  await pipeline.start();

  const client = new Client({ name: AGENT, version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/core/mcp", pipeline.url), {
      requestInit: { headers: { Authorization: `Bearer ${pipeline.token}` } },
    }),
  );
  t.after(() => client.close());
  const review = await startReviewUi(t, { ...env, AUTOPILOT_STATE_DB: join(pipeline.dir, "review-state.db") });

  const mcp: Surface = {
    name: "mcp",
    async commands() {
      const { tools } = await client.listTools();
      return tools.map((x) => ({ name: x.name, input: x.inputSchema as Record<string, unknown> }));
    },
    async give(command, input = {}) {
      const raw = (await client.callTool({ name: command, arguments: input })) as CallToolResult;
      const first = raw.content[0];
      const text = first?.type === "text" ? first.text : "";
      return { refused: raw.isError ? text : null, data: raw.structuredContent ?? {} };
    },
  };
  const http: Surface = {
    name: "http",
    async commands() {
      return (await review.json<{ commands: Described[] }>("/api/core/commands")).commands;
    },
    async give(command, input = {}) {
      const res = await review.post(`/api/core/commands/${command}`, input);
      return res.status === 200 ? { refused: null, data: res.data } : { refused: String(res.data["error"]), data: {} };
    },
  };
  const run = (args: string[]) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, [CLI, "core", ...args], { env: { PATH: process.env["PATH"] ?? "", ...env } }, (error, stdout, stderr) => {
        resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
      });
    });
  const cli: Surface = {
    name: "cli",
    async commands() {
      return (JSON.parse((await run(["commands"])).stdout) as { commands: Described[] }).commands;
    },
    async give(command, input = {}) {
      const flags = Object.entries(input).map(([k, v]) => `--${k.replaceAll("_", "-")}=${String(v)}`);
      const res = await run([command, ...flags]);
      return res.code === 0 ? { refused: null, data: JSON.parse(res.stdout) } : { refused: res.stderr.trim(), data: {} };
    },
  };
  return { mcp, http, cli, all: [mcp, http, cli] };
}
