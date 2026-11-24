// A fake Playwright MCP server for the account tests: one shared page (as with
// --shared-browser-context) with a URL and a focused field, served over Streamable HTTP
// with event-stream answers like the real one. Its answers follow Playwright MCP's:
// browser_snapshot shows the focused field's value (the real snapshot shows the value
// of every text field, password fields included), browser_evaluate runs the function
// against the fake page and prints the result as JSON, and browser_press_key names the
// key it pressed. So a test sees what the agent would see through the proxy.

import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

/** The element an action is on: `target` as Playwright MCP 0.0.84 names it, or `ref` as earlier versions did. */
const TARGET = { ref: z.string().optional(), target: z.string().optional() };

export interface Field {
  tagName: string;
  type: string;
  label: string;
  value: string;
}

/** One tab: its URL, title and the elements a browser_evaluate function added to the page by id. */
export interface FakeTab {
  url: string;
  title: string;
  /** The page's HTML, as document.documentElement.outerHTML shows it. */
  html: string;
  elements: Map<string, { id: string; textContent: string }>;
  /** document.documentElement.dataset: the banner's Continue click leaves its note here. */
  dataset: Record<string, string>;
}

export class FakeBrowser {
  /** Every tab, as browser_tabs lists them; `current` is the one tools act on. */
  readonly tabs: FakeTab[] = [{ url: "about:blank", title: "", html: "", elements: new Map(), dataset: {} }];
  current = 0;
  focused: Field | null = null;
  /** Every field typed into since the last reset, in focus order. */
  readonly fields: Field[] = [];
  /** Tool names called, in order, by any session. */
  readonly calls: string[] = [];
  /**
   * Elements the page shows besides the focused field, in the snapshot as refs e10, e11, ...
   * `depth` nests an element under the element before it with a lower depth (a field inside
   * a dialog), as Playwright's snapshot indents it.
   */
  elements: { role: string; name: string; depth?: number }[] = [];
  /** The body of the snapshot's YAML tree, given in place of the generated one. */
  tree: string | null = null;
  /** Makes browser_snapshot fail, as it does while a file chooser or dialog is open. */
  snapshotError: string | null = null;
  /** What the page's DOM has that matches a human-check selector. */
  challenge = false;
  /** Runs when an element is clicked: the page's reaction. */
  onClick: (() => void) | null = null;
  /** A snapshot answer captured from real Playwright MCP, given by browser_snapshot in place of the generated one. */
  snapshotText: string | null = null;
  /** The role and name of every element clicked, in order. */
  readonly clicked: string[] = [];
  /** Text typed with browser_type, in order. */
  readonly typed: string[] = [];
  /** The paths of every browser_file_upload, in order. */
  readonly uploaded: string[][] = [];
  /** The refs written by browser_fill_form and browser_select_option, in order. */
  readonly filled: string[] = [];
  /** The full-page screenshots taken, in order (the fullPage argument of each). */
  readonly screenshots: boolean[] = [];
  /** The base64 PNG browser_take_screenshot answers with. */
  screenshotPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  #selectedAll = false;
  readonly #sessions = new Map<string, StreamableHTTPServerTransport>();
  #server: Server | undefined;
  #origin = "";

  get origin(): string {
    return this.#origin;
  }

  /** The current tab's HTML. */
  get html(): string {
    return this.#tab().html;
  }

  set html(html: string) {
    this.#tab().html = html;
  }

  /** The current tab's URL. */
  get url(): string {
    return this.#tab().url;
  }

  set url(url: string) {
    const tab = this.#tab();
    tab.url = url;
    tab.elements.clear();
    for (const key of Object.keys(tab.dataset)) delete tab.dataset[key];
  }

  /** Opens a tab at `url` and makes it current, as an agent opening a job in a new tab does. */
  openTab(url: string, title = ""): number {
    this.tabs.push({ url, title, html: "", elements: new Map(), dataset: {} });
    this.current = this.tabs.length - 1;
    this.focused = null;
    return this.current;
  }

  #tab(): FakeTab {
    const tab = this.tabs[this.current];
    if (!tab) throw new Error(`No tab ${this.current}.`);
    return tab;
  }

  /** Focuses a new, empty field, as a click into it would. */
  focus(type: string, label = type): Field {
    const field = { tagName: "INPUT", type, label, value: "" };
    this.focused = field;
    this.#selectedAll = false;
    this.fields.push(field);
    return field;
  }

  reset(): void {
    this.tabs.length = 0;
    this.tabs.push({ url: "about:blank", title: "", html: "", elements: new Map(), dataset: {} });
    this.current = 0;
    this.focused = null;
    this.#selectedAll = false;
    this.fields.length = 0;
    this.calls.length = 0;
    this.elements = [];
    this.tree = null;
    this.snapshotText = null;
    this.snapshotError = null;
    this.challenge = false;
    this.onClick = null;
    this.clicked.length = 0;
    this.typed.length = 0;
    this.uploaded.length = 0;
    this.filled.length = 0;
    this.screenshots.length = 0;
  }

  async start(): Promise<void> {
    this.#server = createServer((req, res) => void this.#handle(req, res));
    await new Promise<void>((resolve) => this.#server?.listen(0, "127.0.0.1", resolve));
    this.#origin = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    for (const transport of this.#sessions.values()) await transport.close();
    this.#server?.closeAllConnections();
    await new Promise<void>((resolve) => this.#server?.close(() => resolve()));
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const id = req.headers["mcp-session-id"];
    const existing = typeof id === "string" ? this.#sessions.get(id) : undefined;
    if (existing) return existing.handleRequest(req, res);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => void this.#sessions.set(sid, transport),
    });
    await this.#mcp().connect(transport);
    await transport.handleRequest(req, res);
  }

  #mcp(): McpServer {
    const server = new McpServer({ name: "fake-playwright", version: "0.0.0" });
    const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
    server.registerTool("browser_navigate", { inputSchema: { url: z.string() } }, ({ url }) => {
      this.calls.push("browser_navigate");
      this.url = url;
      this.focused = null;
      return text(`### Page\n- Page URL: ${url}`);
    });
    server.registerTool("browser_snapshot", {}, () => {
      this.calls.push("browser_snapshot");
      if (this.snapshotError !== null) return { ...text(this.snapshotError), isError: true };
      if (this.snapshotText !== null) return text(this.snapshotText);
      if (this.tree !== null) return text(`### Page\n- Page URL: ${this.url}\n### Snapshot\n\`\`\`yaml\n${this.tree}\n\`\`\``);
      // Playwright quotes a value YAML would misread; a password can start with such a symbol.
      const value = this.focused?.value ?? "";
      const shown = /^[^\w]|: | #/.test(value) ? JSON.stringify(value) : value;
      const field = this.focused ? `\n  - textbox "${this.focused.label}" [active] [ref=e2]: ${shown}` : "";
      const elements = this.elements
        .map((e, i) => {
          const nests = this.elements[i + 1] !== undefined && (this.elements[i + 1]?.depth ?? 0) > (e.depth ?? 0);
          return `\n${"  ".repeat(1 + (e.depth ?? 0))}- ${e.role} "${e.name}" [ref=e${i + 10}]${nests ? ":" : ""}`;
        })
        .join("");
      return text(`### Page\n- Page URL: ${this.url}\n### Snapshot\n\`\`\`yaml\n- generic [ref=e1]:${field}${elements}\n\`\`\``);
    });
    server.registerTool(
      "browser_tabs",
      { inputSchema: { action: z.enum(["list", "new", "close", "select"]), index: z.number().int().optional() } },
      ({ action, index }) => {
        this.calls.push("browser_tabs");
        if (action === "select" && index !== undefined) {
          if (!this.tabs[index]) return { ...text(`Tab ${index} not found`), isError: true };
          this.current = index;
          this.focused = null;
        }
        if (action === "new") this.openTab("about:blank");
        if (action === "close") {
          const at = index ?? this.current;
          if (!this.tabs[at]) return { ...text(`Tab ${at} not found`), isError: true };
          this.tabs.splice(at, 1);
          if (this.current >= at) this.current = Math.max(0, this.current - 1);
          this.focused = null;
        }
        const lines = this.tabs.map((t, i) => `- ${i}:${i === this.current ? " (current)" : ""} [${t.title}] (${t.url})`);
        return text(`### Open tabs\n${lines.join("\n")}`);
      },
    );
    server.registerTool("browser_evaluate", { inputSchema: { function: z.string() } }, (args) => {
      this.calls.push("browser_evaluate");
      const tab = this.#tab();
      const page = {
        activeElement: this.focused ?? null,
        documentElement: { outerHTML: tab.html, dataset: tab.dataset },
        body: { appendChild: (el: { id: string; textContent: string }) => void tab.elements.set(el.id, el) },
        querySelectorAll: () => (this.challenge ? [{ getBoundingClientRect: () => ({ width: 300, height: 80 }) }] : []),
        getElementById: (id: string) => {
          const el = tab.elements.get(id);
          return el ? { ...el, remove: () => void tab.elements.delete(id) } : null;
        },
        createElement: () => ({
          id: "",
          textContent: "",
          style: {},
          setAttribute: () => undefined,
          addEventListener: () => undefined,
          append: () => undefined,
        }),
      };
      const run = new Function("document", "location", `return (${args.function})();`) as (d: unknown, l: unknown) => unknown;
      const value = run(page, { href: this.url });
      return text(`### Result\n${JSON.stringify(value, null, 2)}\n### Ran Playwright code\n\`\`\`js\nawait page.evaluate('...');\n\`\`\``);
    });
    server.registerTool(
      "browser_take_screenshot",
      { inputSchema: { type: z.string().optional(), fullPage: z.boolean().optional() } },
      ({ fullPage }) => {
        this.calls.push("browser_take_screenshot");
        this.screenshots.push(fullPage === true);
        return { content: [{ type: "image" as const, data: this.screenshotPng, mimeType: "image/png" }] };
      },
    );
    server.registerTool("browser_click", { inputSchema: { element: z.string().optional(), ...TARGET } }, (args) => {
      this.calls.push("browser_click");
      const ref = args.ref ?? args.target ?? "";
      const e = this.elements[Number(ref.slice(1)) - 10];
      this.clicked.push(e ? `${e.role} ${e.name}` : ref);
      this.onClick?.();
      return text(`### Ran Playwright code\n\`\`\`js\nawait page.getByRef('${ref}').click();\n\`\`\``);
    });
    server.registerTool("browser_type", { inputSchema: { element: z.string().optional(), ...TARGET, text: z.string() } }, (args) => {
      this.calls.push("browser_type");
      this.typed.push(args.text);
      return text("### Ran Playwright code");
    });
    server.registerTool("browser_file_upload", { inputSchema: { paths: z.array(z.string()).optional() } }, ({ paths }) => {
      this.calls.push("browser_file_upload");
      this.uploaded.push(paths ?? []);
      return text("### Ran Playwright code");
    });
    server.registerTool(
      "browser_fill_form",
      { inputSchema: { fields: z.array(z.object({ name: z.string(), type: z.string(), ...TARGET, value: z.string() })) } },
      ({ fields }) => {
        this.calls.push("browser_fill_form");
        this.filled.push(...fields.map((f) => f.ref ?? f.target ?? ""));
        return text("### Ran Playwright code");
      },
    );
    server.registerTool("browser_select_option", { inputSchema: { element: z.string(), ...TARGET, values: z.array(z.string()) } }, (args) => {
      this.calls.push("browser_select_option");
      this.filled.push(args.ref ?? args.target ?? "");
      return text("### Ran Playwright code");
    });
    server.registerTool("browser_press_key", { inputSchema: { key: z.string() } }, ({ key }) => {
      this.calls.push("browser_press_key");
      // Select all, then Backspace, clears the field, as on a real page.
      if (this.focused && key === "ControlOrMeta+A") this.#selectedAll = true;
      else if (this.focused && key === "Backspace") {
        this.focused.value = this.#selectedAll ? "" : this.focused.value.slice(0, -1);
        this.#selectedAll = false;
      } else if (this.focused && key.length === 1) {
        this.focused.value = this.#selectedAll ? key : this.focused.value + key;
        this.#selectedAll = false;
      }
      return text(`### Ran Playwright code\n\`\`\`js\n// Press ${key}\nawait page.keyboard.press('${key}');\n\`\`\``);
    });
    server.registerTool("browser_find", { inputSchema: { text: z.string().optional() } }, ({ text: wanted }) => {
      this.calls.push("browser_find");
      return text(`### Result\n- heading "${wanted}" [ref=e4]`);
    });
    server.registerTool("browser_close", {}, () => {
      this.calls.push("browser_close");
      return text("closed");
    });
    // Tools Playwright MCP has that the agent may not use through the proxy.
    for (const name of ["browser_run_code_unsafe", "browser_drop", "browser_network_requests", "browser_install"]) {
      server.registerTool(name, { inputSchema: { code: z.string().optional() } }, () => {
        this.calls.push(name);
        return text("ran");
      });
    }
    return server;
  }
}
