// Serves recorded job board responses from test/fixtures over HTTP, so the real
// server fetches them exactly as it fetches the live APIs.
//
// Greenhouse: GET /v1/boards/{board}/jobs?page=N serves greenhouse/{board}.json for
// every page (the live API ignores page), or greenhouse/{board}.page{N}.json for a
// paged board, with an empty page after the last file. Board "wall" answers with an
// HTML bot-wall page; any other board answers 404 like the live API. serve() swaps
// the file behind a board, to show the board's next state (changed or removed postings).

import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const FIXTURES = new URL("./fixtures/greenhouse/", import.meta.url);

export class FixtureServer {
  #server: Server | undefined;
  /** Paths requested, in order, for asserting on paging. */
  readonly requests: string[] = [];
  readonly #files = new Map<string, string>();

  /** Serves greenhouse/{file}.json for `board` from now on. */
  serve(board: string, file: string): void {
    this.#files.set(board, file);
  }

  /** Back to greenhouse/{board}.json for every board. */
  reset(): void {
    this.#files.clear();
  }

  async start(): Promise<string> {
    this.#server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://fixtures");
      this.requests.push(`${url.pathname}${url.search}`);
      const match = /^\/v1\/boards\/([^/]+)\/jobs$/.exec(url.pathname);
      const board = match?.[1];
      const page = Number(url.searchParams.get("page") ?? "1");
      const json = (status: number, body: string): void => {
        res.writeHead(status, { "content-type": "application/json" }).end(body);
      };
      if (!board) return json(404, '{"status":404,"error":"Not found"}');
      if (board === "wall") {
        res.writeHead(200, { "content-type": "text/html" }).end("<html><body>Checking your browser…</body></html>");
        return;
      }
      const whole = new URL(`${this.#files.get(board) ?? board}.json`, FIXTURES);
      if (existsSync(whole)) return json(200, readFileSync(whole, "utf8"));
      const paged = new URL(`${board}.page${page}.json`, FIXTURES);
      if (existsSync(paged)) return json(200, readFileSync(paged, "utf8"));
      if (existsSync(new URL(`${board}.page1.json`, FIXTURES))) return json(200, '{"jobs":[],"meta":{"total":0}}');
      json(404, '{"status":404,"error":"Job not found"}');
    });
    await new Promise<void>((resolve) => this.#server?.listen(0, "127.0.0.1", resolve));
    const { port } = this.#server.address() as AddressInfo;
    return `http://127.0.0.1:${port}/v1`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => (this.#server ? this.#server.close(() => resolve()) : resolve()));
  }
}
