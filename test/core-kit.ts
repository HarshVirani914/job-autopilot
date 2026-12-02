// Drives the new core through its three surfaces as their users do: the agent tools over MCP
// on the real pipeline server, the dashboard's HTTP API on the real review process and
// `otium core` on the real CLI, all over one user data directory.

import { execFile } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { FakeModel } from "./fake-model.ts";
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

const EXAMPLE = new URL("../examples/user-data/", import.meta.url).pathname;

/** The model settings preflight looks for, naming an endpoint nothing listens on; a started server gets a fake one. */
export const MODEL_ENV = { AUTOPILOT_MODEL_PROXY: "127.0.0.1:0", AUTOPILOT_MODEL_API: "http://127.0.0.1:9/v1", AUTOPILOT_MODEL_MODELS: "test-model" };

/** Puts into a user data directory the files a run needs to pass preflight. */
export function makeReady(data: string): void {
  mkdirSync(join(data, "documents"), { recursive: true });
  cpSync(join(EXAMPLE, "documents.yml"), join(data, "documents.yml"));
  cpSync(join(EXAMPLE, "profile"), join(data, "profile"), { recursive: true });
  for (const file of ["transcript.pdf", "enrollment-certificate.pdf"]) writeFileSync(join(data, "documents", file), "%PDF-1.4\n");
}

export interface Kit {
  mcp: Surface;
  http: Surface;
  cli: Surface;
  all: Surface[];
  data: string;
  /** Where `otium login` would store the portals' sessions. */
  sessions: string;
  /** Where the collected set is looked for. */
  collected: string;
  pipeline: PipelineHarness;
}

export interface Options {
  /** More environment for every surface and the server. */
  env?: Record<string, string>;
  /** The search.yml the settings are seeded from; without it, one that reads no company board. */
  search?: string;
  /** Changes the ready user data directory before anything opens it. */
  seed?: (data: string) => void;
}

// No test reads a live board: an adapter a test does not point at a fixture server finds nothing listening.
const NO_BOARDS = Object.fromEntries(
  ["GREENHOUSE", "LEVER", "ASHBY", "SMARTRECRUITERS", "WORKDAY", "PERSONIO", "RECRUITEE", "JOIN", "WORKABLE", "SOFTGARDEN", "DVINCI", "BUNDESAGENTUR"].map(
    (system) => [`AUTOPILOT_${system}_API`, "http://127.0.0.1:9"],
  ),
);

export async function startCore(t: TestContext, options: Options = {}): Promise<Kit> {
  const pipeline = new PipelineHarness({}, { transport: "http" });
  const data = join(pipeline.dir, "data");
  makeReady(data);
  options.seed?.(data);
  // A model that does not answer would pause every run.
  const model = new FakeModel();
  const modelApi = await model.start();
  t.after(() => model.stop());
  const sessions = join(pipeline.dir, "board-sessions.json");
  const search = join(pipeline.dir, "search.yml");
  writeFileSync(search, options.search ?? "job_boards:\n  sites: [linkedin, xing]\n  keywords: [AI Engineer]\n");
  const env = {
    AUTOPILOT_DATA: data,
    AUTOPILOT_ENV_FILE: join(pipeline.dir, "autopilot.env"),
    AUTOPILOT_SEARCH: search,
    // Not the checkout's companies.yml, whose boards would be read.
    AUTOPILOT_COMPANIES: join(pipeline.dir, "companies.yml"),
    AUTOPILOT_COLLECTED: join(pipeline.dir, "collected.json.gz"),
    AUTOPILOT_CORE_TICK_MS: "50",
    AUTOPILOT_STAGING: join(pipeline.dir, "staging"),
    ...NO_BOARDS,
    AUTOPILOT_STATE_DB: pipeline.dbPath,
    AUTOPILOT_BOARD_SESSIONS: sessions,
    AUTOPILOT_PIPELINE_TOKEN: pipeline.token,
    ...MODEL_ENV,
    AUTOPILOT_MODEL_API: modelApi,
    ...options.env,
  };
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
  const review = await startReviewUi(t, env);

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
      const flags = Object.entries(input).map(([k, v]) => `--${k.replaceAll("_", "-")}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`);
      const res = await run([command, ...flags]);
      return res.code === 0 ? { refused: null, data: JSON.parse(res.stdout) } : { refused: res.stderr.trim(), data: {} };
    },
  };
  return { mcp, http, cli, all: [mcp, http, cli], data, sessions, collected: env.AUTOPILOT_COLLECTED, pipeline };
}
