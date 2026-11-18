// The review UI's server (issue #24): a small JSON API over the state database, plus the
// built web app (web/dist) as static files. Local only: it listens on loopback or the
// internal Docker network, answers only to the host names it is reached by, and takes
// actions only from its own page (JSON bodies, same origin), so a website open in
// Harsh's browser cannot press Stop or Done for him. It never reads the vault.
//
//   GET  /api/queue                    the run, the held job and the needs-you queue
//   GET  /api/jobs/:id/screenshot      the flag's screenshot (PNG)
//   POST /api/jobs/:id/resolve         take the job's tab over (see handoff.ts)
//   POST /api/jobs/:id/done            hand it back; the agent finishes from the current page
//   POST /api/stop                     stop the run

import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve as resolvePath, sep } from "node:path";

import { StateError, type RunStore } from "../pipeline/store.ts";
import { done, queue, resolve, screenshotPath, stop } from "./handoff.ts";
import type { TabControl } from "./tabs.ts";

export interface ReviewOptions {
  store: RunStore;
  tabs: TabControl | null;
  /** The noVNC page on the Mac, shown as the place to work in the browser. */
  novncUrl: string;
  /** Flag screenshots are served only from inside this folder (the proof folder). */
  proofDir: string;
  /** The built web app; null serves the API only. */
  staticDir: string | null;
  /** Host names (without port) the server answers to, besides localhost and 127.0.0.1. */
  hosts?: string[];
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

// The app loads nothing from elsewhere: scripts, styles, images and calls stay on this origin.
const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

export function createReviewServer(opts: ReviewOptions): Server {
  const hosts = new Set(["localhost", "127.0.0.1", "[::1]", ...(opts.hosts ?? [])]);
  return createServer((req, res) => {
    handle(opts, hosts, req, res).catch((error: unknown) => {
      if (error instanceof StateError) return send(res, 409, { error: error.message });
      process.stderr.write(`review: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
      if (!res.headersSent) send(res, 500, { error: "The review server failed; see its log." });
      else res.destroy();
    });
  });
}

async function handle(opts: ReviewOptions, hosts: Set<string>, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const host = (req.headers.host ?? "").replace(/:\d+$/, "");
  if (!hosts.has(host)) return send(res, 421, { error: "Unknown host." });
  const url = new URL(req.url ?? "/", "http://review.local");
  const method = req.method ?? "GET";
  const path = url.pathname;

  if (path.startsWith("/api/")) {
    if (method === "POST") {
      const refusal = crossSite(req);
      if (refusal) return send(res, 403, { error: refusal });
      await drain(req);
    } else if (method !== "GET") {
      return send(res, 405, { error: "Method not allowed." });
    }
    const job = /^\/api\/jobs\/([^/]+)\/(screenshot|resolve|done)$/.exec(path);
    if (method === "GET" && path === "/api/queue") return send(res, 200, { ...queue(opts.store), novncUrl: opts.novncUrl });
    if (method === "GET" && job?.[2] === "screenshot") return screenshot(opts, decodeURIComponent(job[1] ?? ""), res);
    if (method === "POST" && job?.[2] === "resolve") {
      return send(res, 200, { ...(await resolve(opts.store, opts.tabs, decodeURIComponent(job[1] ?? ""))), novncUrl: opts.novncUrl });
    }
    if (method === "POST" && job?.[2] === "done") return send(res, 200, await done(opts.store, opts.tabs, decodeURIComponent(job[1] ?? "")));
    if (method === "POST" && path === "/api/stop") return send(res, 200, { run: stop(opts.store) });
    return send(res, 404, { error: "Not found." });
  }

  if (method !== "GET" && method !== "HEAD") return send(res, 405, { error: "Method not allowed." });
  return serveStatic(opts.staticDir, path, res);
}

/** Why a POST is refused as coming from another site, or null. */
function crossSite(req: IncomingMessage): string | null {
  // A JSON body cannot be sent cross-site without a CORS preflight, which this server never grants.
  if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return "Actions take a JSON body.";
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site !== "same-origin" && site !== "none") return "Actions are taken only from the review page.";
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let originHost = "";
    try {
      originHost = new URL(origin).host;
    } catch {
      return "Actions are taken only from the review page.";
    }
    if (originHost !== req.headers.host) return "Actions are taken only from the review page.";
  }
  return null;
}

function screenshot(opts: ReviewOptions, jobId: string, res: ServerResponse): void {
  const file = screenshotPath(opts.store, jobId);
  const root = resolvePath(opts.proofDir);
  if (!file || !resolvePath(file).startsWith(root + sep) || !existsSync(file)) return send(res, 404, { error: "No screenshot." });
  const data = readFileSync(file);
  res.writeHead(200, { ...SECURITY_HEADERS, "content-type": "image/png", "content-length": String(data.length) }).end(data);
}

function serveStatic(dir: string | null, path: string, res: ServerResponse): void {
  if (!dir) return send(res, 404, { error: "The web app is not built (npm run build:web)." });
  const root = resolvePath(dir);
  let file = resolvePath(join(root, normalize(decodeURIComponent(path))));
  if (file !== root && !file.startsWith(root + sep)) return send(res, 404, { error: "Not found." });
  // One page: every path that is not a file gets the app, which routes itself.
  if (!existsSync(file) || !statSync(file).isFile()) file = join(root, "index.html");
  if (!existsSync(file)) return send(res, 404, { error: "The web app is not built (npm run build:web)." });
  const data = readFileSync(file);
  res
    .writeHead(200, { ...SECURITY_HEADERS, "content-type": TYPES[extname(file)] ?? "application/octet-stream", "content-length": String(data.length) })
    .end(data);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res
    .writeHead(status, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "content-length": String(Buffer.byteLength(text)) })
    .end(text);
}

async function drain(req: IncomingMessage): Promise<void> {
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new StateError("Request body too large.");
  }
}
