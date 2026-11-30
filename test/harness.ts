// Test harness: runs the real pipeline server as a child process and talks to it
// as an MCP client over stdio, the way an agent harness does; or, with
// `{ transport: "http" }`, over Streamable HTTP with the bearer token, the way Hermes
// reaches the pipeline.

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const SERVER_ENTRY = new URL("../src/pipeline/main.ts", import.meta.url).pathname;
const PIPELINE_DEFAULT = new URL("./fixtures/pipeline.yml", import.meta.url).pathname;
const FAKE_CV = new URL("./fixtures/fake-cv.mjs", import.meta.url).pathname;

export interface ToolResult {
  isError: boolean;
  text: string;
  data: Record<string, unknown>;
}

export class PipelineHarness {
  readonly dir: string;
  readonly dbPath: string;
  #client: Client | undefined;
  #transport: StdioClientTransport | StreamableHTTPClientTransport | undefined;
  #child: ChildProcess | undefined;
  readonly #http: boolean;

  /** Over HTTP: the token the server requires, and its endpoint once started. */
  readonly token: string;
  url: string | undefined;

  /** Everything the server wrote to stderr (its log), across restarts; also passed on to this process's stderr. */
  stderr = "";

  /** Extra environment for the server, for example the profile or the test clock. */
  env: Record<string, string>;

  /** `dbPath` shares another harness's state database, as a second server process would. */
  constructor(env: Record<string, string> = {}, options: { dbPath?: string; transport?: "stdio" | "http" } = {}) {
    this.dir = mkdtempSync(join(tmpdir(), "autopilot-test-"));
    this.dbPath = options.dbPath ?? join(this.dir, "state.db");
    this.env = env;
    this.#http = options.transport === "http";
    this.token = randomBytes(32).toString("hex");
  }

  async start(): Promise<void> {
    // The collected set defaults into the test's own folder, so a set downloaded into
    // runs/ of the checkout never reaches a test.
    // The pipeline config defaults to the shipped caps and pacing.
    const env: Record<string, string> = {
      AUTOPILOT_COLLECTED: join(this.dir, "collected.json.gz"),
      // The settings are kept in the data directory, so each server gets one of its own.
      AUTOPILOT_DATA: join(this.dir, "data"),
      // The first start imports autopilot.env from the checkout; a test must not import this Mac's own.
      AUTOPILOT_ENV_FILE: join(this.dir, "autopilot.env"),
      AUTOPILOT_PIPELINE: PIPELINE_DEFAULT,
      // next_job and next_application answer an empty queue at once; the long-poll test sets its own.
      AUTOPILOT_LONG_POLL_SECONDS: "0",
      // The CV commands are fakes with the real command line (test/fixtures/fake-cv.mjs):
      // a real build needs Chromium and poppler. test/cv-*.test.ts drive the real ones.
      AUTOPILOT_CV_SCRIPT: FAKE_CV,
      // Opening a board page needs a permit from use_site in a real night. Most tests open
      // board pages without asking one; test/board-permits.test.ts turns it on.
      AUTOPILOT_BOARD_PERMITS: "off",
      ...this.env,
      AUTOPILOT_STATE_DB: this.dbPath,
    };
    if (!env["PATH"] && process.env["PATH"]) env["PATH"] = process.env["PATH"];
    if (this.#http) return this.#startHttp(env);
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

  /**
   * Starts the server listening on a free loopback port and connects
   * with the token. Resolves once it is connected; rejects with the server's log when the
   * server exits first (as it must without a token).
   */
  async #startHttp(env: Record<string, string>): Promise<void> {
    const child = spawn(process.execPath, [SERVER_ENTRY], {
      env: { AUTOPILOT_PIPELINE_LISTEN: "127.0.0.1:0", AUTOPILOT_PIPELINE_TOKEN: this.token, ...env },
      stdio: ["ignore", "ignore", "pipe"],
    });
    this.#child = child;
    const url = await new Promise<string>((resolve, reject) => {
      child.stderr?.on("data", (chunk: Buffer) => {
        this.stderr += chunk.toString("utf8");
        process.stderr.write(chunk);
        const m = /pipeline MCP listening on (\S+)/.exec(this.stderr);
        if (m?.[1]) resolve(m[1]);
      });
      child.once("exit", (code) => reject(new Error(`pipeline server exited with ${String(code)}:\n${this.stderr}`)));
    });
    this.url = url;
    this.#transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${this.token}` } },
    });
    this.#client = new Client({ name: "pipeline-test", version: "0.0.0" });
    await this.#client.connect(this.#transport);
  }

  /** What the server's MCP initialize answer told the client to do first. */
  get instructions(): string | undefined {
    return this.#client?.getInstructions();
  }

  /** Clean shutdown, as when the harness disconnects. */
  async stop(): Promise<void> {
    if (this.#transport instanceof StreamableHTTPClientTransport) await this.#transport.terminateSession().catch(() => undefined);
    await this.#client?.close();
    this.#client = undefined;
    this.#transport = undefined;
    await this.#stopChild("SIGTERM");
  }

  /** Kills the server process without warning, as in a crash. */
  async crash(): Promise<void> {
    const pid = this.#transport instanceof StdioClientTransport ? this.#transport.pid : null;
    if (pid) process.kill(pid, "SIGKILL");
    await this.#stopChild("SIGKILL");
    await this.#client?.close().catch(() => undefined);
    this.#client = undefined;
    this.#transport = undefined;
  }

  async #stopChild(signal: NodeJS.Signals): Promise<void> {
    const child = this.#child;
    this.#child = undefined;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.kill(signal);
    });
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  async listTools(): Promise<string[]> {
    const { tools } = await this.#mustClient().listTools();
    return tools.map((t) => t.name).sort();
  }

  /** Each tool's description, as the agent reads it. */
  async toolDescriptions(): Promise<Record<string, string>> {
    const { tools } = await this.#mustClient().listTools();
    return Object.fromEntries(tools.map((t) => [t.name, t.description ?? ""]));
  }

  /** Each tool with the names of its arguments. */
  async listToolSchemas(): Promise<{ name: string; args: string[] }[]> {
    const { tools } = await this.#mustClient().listTools();
    return tools.map((t) => ({ name: t.name, args: Object.keys(t.inputSchema.properties ?? {}) }));
  }

  /** A tool's declared output schema, as a harness validating results against it (Hermes does) sees it. */
  async outputSchema(name: string): Promise<Record<string, any> | undefined> {
    const { tools } = await this.#mustClient().listTools();
    return tools.find((t) => t.name === name)?.outputSchema;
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
