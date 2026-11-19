// Serves recorded job board responses from test/fixtures over HTTP, so the real
// server fetches them exactly as it fetches the live APIs. The discovery tests start
// one fixture server per source system, so each system has a host of its own, as the
// live APIs do, and the per-host limiter keeps them apart.
//
// Routes (every server answers all of them; `{dir}` is the system's fixture folder):
//
// - Greenhouse: GET /v1/boards/{board}/jobs?page=N serves greenhouse/{board}.json for
//   every page (the live API ignores page), or greenhouse/{board}.page{N}.json for a
//   paged board, with an empty page after the last file.
// - Lever: GET /v0/postings/{board}?mode=json&skip=S&limit=L serves the slice
//   [S, S+L) of the array in lever/{board}.json.
// - Ashby: GET /posting-api/job-board/{board} serves ashby/{board}.json.
// - SmartRecruiters: GET /v1/companies/{board}/postings?offset=O&limit=L serves the
//   slice of `content` in smartrecruiters/{board}.json with totalFound; GET
//   /v1/companies/{board}/postings/{id} serves `details[id]` from the same file.
// - Workday: POST /wday/cxs/{company}/{site}/jobs with { offset, limit } serves the
//   slice of `jobPostings` in workday/{company}.json with total; GET
//   /wday/cxs/{company}/{site}{externalPath} serves `details[externalPath]`.
// - Personio: GET /tenant/{board}/xml serves personio/{board}.xml as XML.
// - Recruitee: GET /tenant/{board}/api/offers/ serves recruitee/{board}.json.
// - softgarden: GET /tenant/{board}/jobs.feed.json serves softgarden/{board}.json.
// - d.vinci: GET /tenant/{board}/jobPublication/list.json serves dvinci/{board}.json.
// - Workable: GET /api/v1/widget/accounts/{board} serves workable/{board}.json.
// - Join: GET /companies/{board} serves an HTML company page that embeds `company`
//   of join/{board}.json the way the live page does; POST /candidate-api/graphql
//   serves the page of `items` asked for, from the file whose company has the
//   requested companyId.
//
// - Bundesagentur: GET /pc/v6/jobs and GET /pc/v4/app/jobs serve the page asked for
//   (page, size) of the `v6` or `v4` entries in bundesagentur/{slug}.json, where the
//   slug is the `was` keywords lowercased with dashes for spaces; a file without the
//   version answers 404, and `filler: N` adds N entries with titles no search keeps.
//   v6 leaves out its list when it found nothing, as the live API does. GET
//   /pc/v4/jobdetails/{base64(refnr)} serves `details[refnr]` from any of the files
//   (board "details").
//
// Board "wall" answers every request with an HTML bot-wall page. A board without a
// file answers 404 like the live APIs. serve() swaps the file behind a board, to show
// the board's next state; script() queues responses (403, 429, a challenge page)
// that the next requests for a board get before the file.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

const FIXTURES = new URL("./fixtures/", import.meta.url);

export const WALL_PAGE = "<html><head><title>Just a moment...</title></head><body>Checking your browser…</body></html>";

export interface ScriptedResponse {
  status: number;
  /** Seconds, sent as Retry-After. */
  retryAfter?: number;
  /** Answer with the HTML bot-wall page instead of a JSON error. */
  wall?: boolean;
}

export interface RecordedRequest {
  method: string;
  path: string;
  /** performance.now() when the request arrived. */
  at: number;
  /** Requests in flight on this server when this one arrived, itself included. */
  inFlight: number;
  body: string;
}

export class FixtureServer {
  #server: Server | undefined;
  /** Paths requested, in order, for asserting on paging. */
  readonly requests: string[] = [];
  /** Every request with its arrival time and the requests in flight with it. */
  readonly log: RecordedRequest[] = [];
  /** Milliseconds each response waits before it is sent, to hold requests in flight. */
  delayMs = 0;
  readonly #files = new Map<string, string>();
  readonly #scripts = new Map<string, (ScriptedResponse | "file")[]>();
  #inFlight = 0;
  #held: PromiseWithResolvers<void> | null = null;

  /**
   * Holds every response from now on until the returned function is called, so a test
   * can keep a board's read in flight for as long as it needs.
   */
  hold(): () => void {
    const held = Promise.withResolvers<void>();
    this.#held = held;
    return () => {
      if (this.#held === held) this.#held = null;
      held.resolve();
    };
  }

  /** Serves {file}.json for `board` from now on, in the system's folder. */
  serve(board: string, file: string): void {
    this.#files.set(board, file);
  }

  /** The next requests for `board` get these responses, one each, before the file; "file" serves the file. */
  script(board: string, ...responses: (ScriptedResponse | "file")[]): void {
    this.#scripts.set(board, [...(this.#scripts.get(board) ?? []), ...responses]);
  }

  /** Back to {board}.json for every board, with no scripts, delay or recorded requests. */
  reset(): void {
    this.#files.clear();
    this.#scripts.clear();
    this.delayMs = 0;
    this.#held?.resolve();
    this.#held = null;
    this.requests.length = 0;
    this.log.length = 0;
  }

  async start(): Promise<string> {
    this.#server = createServer((req, res) => void this.#handle(req, res));
    await new Promise<void>((resolve) => this.#server?.listen(0, "127.0.0.1", resolve));
    const { port } = this.#server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => (this.#server ? this.#server.close(() => resolve()) : resolve()));
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://fixtures");
    this.#inFlight++;
    const at = performance.now();
    let body = "";
    for await (const chunk of req) body += String(chunk);
    this.requests.push(`${url.pathname}${url.search}`);
    this.log.push({ method: req.method ?? "GET", path: `${url.pathname}${url.search}`, at, inFlight: this.#inFlight, body });
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    if (this.#held) await this.#held.promise;
    this.#inFlight--;

    const json = (status: number, value: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" }).end(typeof value === "string" ? value : JSON.stringify(value));
    };
    const route = this.#route(url, req.method ?? "GET", body);
    if (!route) return json(404, { error: "Not found" });
    const { board } = route;

    const scripted = this.#scripts.get(board)?.shift();
    if (scripted && scripted !== "file") {
      const headers: Record<string, string> = scripted.wall
        ? { "content-type": "text/html", "cf-mitigated": "challenge" }
        : { "content-type": "application/json" };
      if (scripted.retryAfter !== undefined) headers["retry-after"] = String(scripted.retryAfter);
      res.writeHead(scripted.status, headers).end(scripted.wall ? WALL_PAGE : JSON.stringify({ error: `HTTP ${scripted.status}` }));
      return;
    }
    if (board === "wall") {
      res.writeHead(200, { "content-type": "text/html" }).end(WALL_PAGE);
      return;
    }
    const answer = route.answer(this.#files.get(board) ?? board, body);
    if (answer === null) return json(404, { error: "Not found" });
    if (answer instanceof Raw) {
      res.writeHead(200, { "content-type": answer.contentType }).end(answer.body);
      return;
    }
    json(200, answer);
  }

  #route(url: URL, method: string, body: string): { board: string; answer: (file: string, body: string) => unknown } | null {
    const path = url.pathname;
    const q = url.searchParams;
    let m: RegExpExecArray | null;

    if ((m = /^\/v1\/boards\/([^/]+)\/jobs$/.exec(path))) {
      const board = decodeURIComponent(m[1] as string);
      return { board, answer: (file) => greenhouse(file, board, Number(q.get("page") ?? "1")) };
    }
    if ((m = /^\/v0\/postings\/([^/]+)$/.exec(path))) {
      return {
        board: decodeURIComponent(m[1] as string),
        answer: (file) => {
          const all = load("lever", file);
          if (!Array.isArray(all)) return null;
          const skip = Number(q.get("skip") ?? "0");
          return all.slice(skip, skip + Number(q.get("limit") ?? String(all.length)));
        },
      };
    }
    if ((m = /^\/posting-api\/job-board\/([^/]+)$/.exec(path))) {
      return { board: decodeURIComponent(m[1] as string), answer: (file) => load("ashby", file) };
    }
    if ((m = /^\/v1\/companies\/([^/]+)\/postings(?:\/([^/]+))?$/.exec(path))) {
      const id = m[2] === undefined ? null : decodeURIComponent(m[2]);
      return {
        board: decodeURIComponent(m[1] as string),
        answer: (file) => {
          const doc = load("smartrecruiters", file) as { content: unknown[]; details?: Record<string, unknown> } | null;
          if (!doc) return null;
          if (id !== null) return doc.details?.[id] ?? null;
          const offset = Number(q.get("offset") ?? "0");
          const limit = Number(q.get("limit") ?? "100");
          return { offset, limit, totalFound: doc.content.length, content: doc.content.slice(offset, offset + limit) };
        },
      };
    }
    if ((m = /^\/wday\/cxs\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path))) {
      const rest = m[3] ?? "";
      return {
        board: decodeURIComponent(m[1] as string),
        answer: (file, body) => {
          const doc = load("workday", file) as { jobPostings: unknown[]; details?: Record<string, unknown> } | null;
          if (!doc) return null;
          if (method === "POST" && rest === "/jobs") {
            const { offset = 0, limit = 20 } = JSON.parse(body || "{}") as { offset?: number; limit?: number };
            if (limit > 20) return null;
            return { total: doc.jobPostings.length, jobPostings: doc.jobPostings.slice(offset, offset + limit) };
          }
          return doc.details?.[decodeURIComponent(rest)] ?? null;
        },
      };
    }
    if ((m = /^\/tenant\/([^/]+)\/(xml|api\/offers\/|jobs\.feed\.json|jobPublication\/list\.json)$/.exec(path))) {
      const feed = m[2] as string;
      return {
        board: decodeURIComponent(m[1] as string),
        answer: (file) => {
          if (feed === "xml") {
            const xml = new URL(`personio/${file}.xml`, FIXTURES);
            return existsSync(xml) ? new Raw("text/xml", readFileSync(xml, "utf8")) : null;
          }
          return load(feed === "api/offers/" ? "recruitee" : feed === "jobs.feed.json" ? "softgarden" : "dvinci", file);
        },
      };
    }
    if ((m = /^\/api\/v1\/widget\/accounts\/([^/]+)$/.exec(path))) {
      return { board: decodeURIComponent(m[1] as string), answer: (file) => load("workable", file) };
    }
    if ((m = /^\/companies\/([^/]+)$/.exec(path))) {
      return {
        board: decodeURIComponent(m[1] as string),
        answer: (file) => {
          const doc = load("join", file) as JoinFixture | null;
          return doc ? new Raw("text/html; charset=utf-8", joinPage(doc)) : null;
        },
      };
    }
    if (path === "/candidate-api/graphql" && method === "POST") {
      return {
        board: joinBoard(body) ?? "unknown-company",
        answer: (file, raw) => {
          const doc = load("join", file) as JoinFixture | null;
          const input = joinInput(raw);
          const { page = 1, pageSize = 5 } = input?.paginationPage ?? {};
          const items = doc?.items ?? [];
          const pageCount = Math.ceil(items.length / pageSize);
          return { data: { publicJobs: { items: items.slice((page - 1) * pageSize, page * pageSize), pageInfo: { pageCount, rowCount: items.length } } } };
        },
      };
    }
    if ((m = /^\/pc\/(v6\/jobs|v4\/app\/jobs)$/.exec(path))) {
      const version = m[1] === "v6/jobs" ? "v6" : "v4";
      const board = (q.get("was") ?? "").trim().toLowerCase().replace(/\s+/g, "-");
      return { board, answer: (file) => bundesagenturSearch(file, version, Number(q.get("page") ?? "1"), Number(q.get("size") ?? "50")) };
    }
    if ((m = /^\/pc\/v4\/jobdetails\/([^/]+)$/.exec(path))) {
      const refnr = Buffer.from(decodeURIComponent(m[1] as string), "base64").toString("utf8");
      return { board: "details", answer: () => bundesagenturDetail(refnr) };
    }
    return null;
  }
}

interface BundesagenturFixture {
  v6?: unknown[];
  v4?: unknown[];
  filler?: number;
  details?: Record<string, unknown>;
}

function bundesagenturSearch(file: string, version: "v6" | "v4", page: number, size: number): unknown {
  const doc = load("bundesagentur", file) as BundesagenturFixture | null;
  const listed = doc?.[version];
  if (!doc || !listed) return null;
  const filler = Array.from({ length: doc.filler ?? 0 }, (_, i) =>
    version === "v6"
      ? { referenznummer: `10000-filler-${i}`, stellenangebotsTitel: `Verkäufer/in Filiale ${i}`, firma: "Handel GmbH" }
      : { refnr: `10000-filler-${i}`, titel: `Verkäufer/in Filiale ${i}`, arbeitgeber: "Handel GmbH" },
  );
  const all = [...listed, ...filler];
  const entries = all.slice((page - 1) * size, page * size);
  const listKey = version === "v6" ? "ergebnisliste" : "stellenangebote";
  return { ...(entries.length > 0 || version === "v4" ? { [listKey]: entries } : {}), maxErgebnisse: all.length, page, size };
}

function bundesagenturDetail(refnr: string): unknown {
  for (const name of readdirSync(new URL("bundesagentur/", FIXTURES))) {
    const doc = JSON.parse(readFileSync(new URL(`bundesagentur/${name}`, FIXTURES), "utf8")) as BundesagenturFixture;
    if (doc.details?.[refnr] !== undefined) return doc.details[refnr];
  }
  return null;
}

/** A response body served as it is, with its own content type. */
class Raw {
  readonly contentType: string;
  readonly body: string;
  constructor(contentType: string, body: string) {
    this.contentType = contentType;
    this.body = body;
  }
}

interface JoinFixture {
  /** Which of the two page-data shapes the live site serves the page embeds; default "pageData". */
  pageShape?: "pageData" | "initialState";
  company: { id: number; name: string; domain: string };
  items: unknown[];
}

function joinInput(body: string): { companyId?: number; paginationPage?: { page?: number; pageSize?: number } } | undefined {
  return (JSON.parse(body || "{}") as { variables?: { input?: { companyId?: number; paginationPage?: { page?: number; pageSize?: number } } } }).variables?.input;
}

/** The join fixture whose company has the id a GraphQL request asks for. */
function joinBoard(body: string): string | null {
  const id = joinInput(body)?.companyId;
  for (const name of readdirSync(new URL("join/", FIXTURES))) {
    const doc = JSON.parse(readFileSync(new URL(`join/${name}`, FIXTURES), "utf8")) as JoinFixture;
    if (doc.company.id === id) return name.replace(/\.json$/, "");
  }
  return null;
}

/** The company page, with the Next.js page data the live page embeds (first five jobs only). */
function joinPage(doc: JoinFixture): string {
  const state = { job: null, jobs: { items: doc.items.slice(0, 5) }, company: doc.company };
  const data = { props: { pageProps: { locale: "en-us", [doc.pageShape ?? "pageData"]: state } } };
  return `<!DOCTYPE html><html lang="en"><head><title>Jobs at ${doc.company.name} | JOIN</title></head><body><div id="__next"></div><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(data)}</script></body></html>`;
}

function greenhouse(file: string, board: string, page: number): unknown {
  const whole = load("greenhouse", file);
  if (whole !== null) return whole;
  const paged = load("greenhouse", `${board}.page${page}`);
  if (paged !== null) return paged;
  if (existsSync(new URL(`greenhouse/${board}.page1.json`, FIXTURES))) return { jobs: [], meta: { total: 0 } };
  return null;
}

function load(dir: string, file: string): unknown {
  const url = new URL(`${dir}/${file}.json`, FIXTURES);
  return existsSync(url) ? JSON.parse(readFileSync(url, "utf8")) : null;
}
