// Test harness: runs the real pipeline server as a child process and talks to it
// as an MCP client over stdio, the way an agent harness does.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const SERVER_ENTRY = new URL("../src/pipeline/main.ts", import.meta.url).pathname;
const PIPELINE_ANY_HOUR = new URL("./fixtures/pipeline.yml", import.meta.url).pathname;

export interface ToolResult {
  isError: boolean;
  text: string;
  data: Record<string, unknown>;
}

export class PipelineHarness {
  readonly dir: string;
  readonly dbPath: string;
  #client: Client | undefined;
  #transport: StdioClientTransport | undefined;

  /** Everything the server wrote to stderr (its log), across restarts; also passed on to this process's stderr. */
  stderr = "";

  /** Extra environment for the server, for example AUTOPILOT_PROFILE or AUTOPILOT_NOW. */
  env: Record<string, string>;

  /** `dbPath` shares another harness's state database, as a second server process would. */
  constructor(env: Record<string, string> = {}, options: { dbPath?: string } = {}) {
    this.dir = mkdtempSync(join(tmpdir(), "autopilot-test-"));
    this.dbPath = options.dbPath ?? join(this.dir, "state.db");
    this.env = env;
  }

  async start(): Promise<void> {
    // The collected set defaults into the test's own folder, so a set downloaded into
    // runs/ of the checkout never reaches a test.
    // The pipeline config defaults to one with the run window off, so a test works at any
    // hour of its clock; the run window tests set their own.
    const env: Record<string, string> = {
      AUTOPILOT_COLLECTED: join(this.dir, "collected.json.gz"),
      AUTOPILOT_PIPELINE: PIPELINE_ANY_HOUR,
      ...this.env,
      AUTOPILOT_STATE_DB: this.dbPath,
    };
    if (!env["PATH"] && process.env["PATH"]) env["PATH"] = process.env["PATH"];
    this.#transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_ENTRY],
      env,
      stderr: "pipe",
    });
    this.#transport.stderr?.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
      process.stderr.write(chunk);
    });
    this.#client = new Client({ name: "pipeline-test", version: "0.0.0" });
    await this.#client.connect(this.#transport);
  }

  /** Clean shutdown, as when the harness disconnects. */
  async stop(): Promise<void> {
    await this.#client?.close();
    this.#client = undefined;
    this.#transport = undefined;
  }

  /** Kills the server process without warning, as in a crash. */
  async crash(): Promise<void> {
    const pid = this.#transport?.pid;
    if (pid) process.kill(pid, "SIGKILL");
    await this.#client?.close().catch(() => undefined);
    this.#client = undefined;
    this.#transport = undefined;
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  async listTools(): Promise<string[]> {
    const { tools } = await this.#mustClient().listTools();
    return tools.map((t) => t.name).sort();
  }

  /** Each tool with the names of its arguments. */
  async listToolSchemas(): Promise<{ name: string; args: string[] }[]> {
    const { tools } = await this.#mustClient().listTools();
    return tools.map((t) => ({ name: t.name, args: Object.keys(t.inputSchema.properties ?? {}) }));
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    const raw = (await this.#mustClient().callTool({ name, arguments: args })) as CallToolResult;
    const first = raw.content[0];
    return {
      isError: raw.isError === true,
      text: first?.type === "text" ? first.text : "",
      data: raw.structuredContent ?? {},
    };
  }

  async dispose(): Promise<void> {
    await this.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }

  #mustClient(): Client {
    if (!this.#client) throw new Error("Server is not running; call start() first.");
    return this.#client;
  }
}
