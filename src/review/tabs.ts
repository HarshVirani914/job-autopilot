// The review UI's view of the browser's tabs (issue #24). It talks to Playwright MCP in
// directly, in a session of its own: with --shared-browser-context every session sees the
// same tabs, so it can find the tab a flagged job was left in, bring it to the front and
// put up the your-turn banner. Its answers never
// reach an agent, and it never reads a page's text, so the vault proxy is not in the way.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export interface Tab {
  index: number;
  url: string;
  title: string;
  current: boolean;
}

export interface TabControl {
  list(): Promise<Tab[]>;
  select(index: number): Promise<void>;
  /** Runs a browser_evaluate function in the current tab; returns its result, parsed from JSON when it is JSON. */
  evaluate(fn: string): Promise<unknown>;
  /** Closes the tab at `index`; the other tabs' indexes after it move down by one. */
  closeTab(index: number): Promise<void>;
  close(): Promise<void>;
}

export class BrowserUnreachable extends Error {}

export class PlaywrightTabs implements TabControl {
  readonly #url: URL;
  #client: Client | null = null;

  /** `upstream` is Playwright MCP's origin, for example http://browser:8931. */
  constructor(upstream: string) {
    this.#url = new URL(`${upstream.replace(/\/+$/, "")}/mcp`);
  }

  async list(): Promise<Tab[]> {
    return parseTabs(await this.#call("browser_tabs", { action: "list" }));
  }

  async select(index: number): Promise<void> {
    await this.#call("browser_tabs", { action: "select", index });
  }

  async closeTab(index: number): Promise<void> {
    await this.#call("browser_tabs", { action: "close", index });
  }

  async evaluate(fn: string): Promise<unknown> {
    return parseResult(await this.#call("browser_evaluate", { function: fn }));
  }

  async close(): Promise<void> {
    await this.#client?.close().catch(() => undefined);
    this.#client = null;
  }

  async #call(name: string, args: Record<string, unknown>): Promise<string> {
    let res: CallToolResult;
    try {
      res = (await (await this.#connect()).callTool({ name, arguments: args })) as CallToolResult;
    } catch {
      // A broken session is dropped, so the next call starts a fresh one.
      await this.close();
      throw new BrowserUnreachable(`The browser did not answer ${name}.`);
    }
    const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
    if (res.isError) throw new BrowserUnreachable(`The browser refused ${name}.`);
    return text;
  }

  async #connect(): Promise<Client> {
    if (this.#client) return this.#client;
    const client = new Client({ name: "autopilot-review", version: "0.1.0" });
    await client.connect(new StreamableHTTPClientTransport(this.#url));
    this.#client = client;
    return client;
  }
}

/** Playwright MCP's tab list: lines like `- 0: (current) [Title] (https://…)`. */
export function parseTabs(text: string): Tab[] {
  const tabs: Tab[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^- (\d+):\s*(\(current\))?\s*\[(.*)\]\s*\((.*)\)\s*$/.exec(line.trim());
    if (m) tabs.push({ index: Number(m[1]), current: m[2] !== undefined, title: m[3] ?? "", url: m[4] ?? "" });
  }
  return tabs;
}

/** The value under `### Result` in a browser_evaluate answer. */
export function parseResult(text: string): unknown {
  const m = /### Result\s*\n([\s\S]*?)(?:\n###|$)/.exec(text);
  const raw = (m?.[1] ?? "").trim();
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}
