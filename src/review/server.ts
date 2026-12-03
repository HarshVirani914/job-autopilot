// The dashboard's server: the core's commands and the settings, keys and portal accounts as a
// small JSON API, plus the built web app (web/dist) as static files. Local only: it listens on
// loopback, answers only to the host names it is reached by, and takes actions only from its own
// page (JSON bodies, same origin), so a website open in the user's browser cannot start or stop a
// run for them. It owns no pipeline logic.
//
//   GET  /api/commands               the core's command list
//   POST /api/commands/:name         give one; the body is its input
//   GET  /api/settings...            what the settings pages show; POST saves
//   GET  /api/secrets, POST ...      which keys are stored; set, delete, rotate
//   POST /api/model/*, /api/mail/*   try the model endpoint and the mailbox
//   GET|POST /api/vault...           the portal accounts, a password only when asked for

import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve as resolvePath, sep } from "node:path";

import { touchActivity } from "../service/activity.ts";
import { Refusal, type Core } from "../core/core.ts";
import { BodyTooLargeError, readBody } from "../util/http.ts";
import { listEndpointModels, saveMail, saveModel, secretsView, testMail, testModel } from "./connections.ts";
import type { ControlConfig } from "./control-config.ts";
import { ReviewError } from "./error.ts";
import { changeSecret, secretsStatus } from "./secrets-api.ts";
import { applySettings, previewSettings, settingsHistory, settingsOverview } from "./settings-api.ts";
import { modelContext, saveSettings, settingsView } from "./settings.ts";
import { VAULT_VIEW, vaultAccounts, vaultLogin, vaultUpdate, type VaultAccess } from "./vault-view.ts";

export interface ReviewOptions {
  /** The core, whose commands are served under /api/commands. */
  core: Core;
  /** The built web app; null serves the API only. */
  staticDir: string | null;
  /** Host names (without port) the server answers to, besides localhost and 127.0.0.1. */
  hosts?: string[];
  /** The portal accounts' vault, opened only when the user asks; without it the Vault page answers 503. */
  vault?: VaultAccess;
  /** The settings pages; without it those routes answer 503. */
  control?: ControlConfig;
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

/** The dashboard's server, not yet listening. */
export function createReviewServer(opts: ReviewOptions): Server {
  const hosts = new Set(["localhost", "127.0.0.1", "[::1]", ...(opts.hosts ?? [])]);
  return createServer((req, res) => {
    handle(opts, hosts, req, res).catch((error: unknown) => {
      if (error instanceof Refusal) return send(res, 409, { error: error.message });
      if (error instanceof ReviewError) return send(res, error.status, { error: error.message });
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

  if (!path.startsWith("/api/")) {
    if (method !== "GET" && method !== "HEAD") return send(res, 405, { error: "Method not allowed." });
    return serveStatic(opts.staticDir, path, res);
  }
  touchActivity();
  let body: Record<string, unknown> = {};
  if (method === "POST") {
    const refusal = crossSite(req);
    if (refusal) return send(res, 403, { error: refusal });
    // One upload carries a whole document, written as base64.
    body = await readJson(req, path === "/api/commands/upload_document" ? 15 * 1024 * 1024 : 64 * 1024);
  } else if (method !== "GET") {
    return send(res, 405, { error: "Method not allowed." });
  }
  if (method === "GET" && path === "/api/commands") return send(res, 200, { commands: opts.core.commands("dashboard") });
  const command = /^\/api\/commands\/([^/]+)$/.exec(path);
  if (method === "POST" && command) return send(res, 200, await opts.core.give(decodeURIComponent(command[1] ?? ""), body, "dashboard"));
  if (method === "GET" && path === "/api/vault") return send(res, 200, VAULT_VIEW);
  if (method === "GET" && path === "/api/vault/accounts") return send(res, 200, await vaultAccounts(opts.vault ?? null));
  if (method === "POST" && path === "/api/vault/login") return send(res, 200, await vaultLogin(opts.vault ?? null, body["site"]));
  if (method === "POST" && path === "/api/vault/update") return send(res, 200, await vaultUpdate(opts.vault ?? null, body));
  const control = await controlRoute(opts, method, path, url, body);
  if (control !== undefined) return send(res, 200, control);
  return send(res, 404, { error: "Not found." });
}

const CONTROL = /^\/api\/(settings(\/(context|secrets|all|preview|apply|history|model|mail))?|secrets(\/(set|delete|rotate))?|model\/(list|test)|mail\/test)$/;

/** The settings pages' routes: the answer, or undefined when no route matches. */
async function controlRoute(opts: ReviewOptions, method: string, path: string, url: URL, body: Record<string, unknown>): Promise<unknown> {
  if (!CONTROL.test(path)) return undefined;
  const cfg = opts.control;
  if (!cfg) throw new ReviewError(503, "Settings are not configured on this server.");
  if (method === "GET" && path === "/api/settings") return settingsView(cfg);
  if (method === "GET" && path === "/api/settings/context") return modelContext(cfg);
  if (method === "POST" && path === "/api/settings") return saveSettings(cfg, body);
  if (method === "GET" && path === "/api/settings/secrets") return secretsView(cfg);
  if (method === "GET" && path === "/api/secrets") return secretsStatus(cfg);
  if (method === "POST" && /^\/api\/secrets\/(set|delete|rotate)$/.test(path)) return changeSecret(cfg, path.slice("/api/secrets/".length) as "set" | "delete" | "rotate", body);
  if (method === "GET" && path === "/api/settings/all") return settingsOverview(cfg);
  if (method === "POST" && path === "/api/settings/preview") return previewSettings(cfg, body);
  if (method === "POST" && path === "/api/settings/apply") return applySettings(cfg, body);
  if (method === "GET" && path === "/api/settings/history") return settingsHistory(cfg, url.searchParams.get("key"));
  if (method === "POST" && path === "/api/settings/model") return saveModel(cfg, body).then(() => settingsView(cfg));
  if (method === "POST" && path === "/api/settings/mail") return saveMail(cfg, body).then(() => settingsView(cfg));
  if (method === "POST" && path === "/api/model/list") return listEndpointModels(cfg, body);
  if (method === "POST" && path === "/api/model/test") return testModel(cfg, body);
  if (method === "POST" && path === "/api/mail/test") return testMail(cfg);
  return undefined;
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

function serveStatic(dir: string | null, path: string, res: ServerResponse): void {
  if (!dir) return send(res, 404, { error: "The web app is not built (npm run build:web)." });
  const root = resolvePath(dir);
  let file = resolvePath(join(root, normalize(decodeURIComponent(path))));
  if (file !== root && !file.startsWith(root + sep)) return send(res, 404, { error: "Not found." });
  // One page: every path that is not a file gets the app, which routes itself.
  if (!existsSync(file) || !statSync(file).isFile()) file = join(root, "index.html");
  if (!existsSync(file)) return send(res, 404, { error: "The web app is not built (npm run build:web)." });
  const data = staticFile(file);
  res
    .writeHead(200, { ...SECURITY_HEADERS, "content-type": TYPES[extname(file)] ?? "application/octet-stream", "content-length": String(data.length) })
    .end(data);
}

// The built web app is read once and served from memory; a rebuild (npm run build:web) changes
// a file's size or time, which is noticed with one stat, so the server needs no restart.
const staticCache = new Map<string, { mtimeMs: number; size: number; data: Buffer }>();

function staticFile(file: string): Buffer {
  const { mtimeMs, size } = statSync(file);
  const hit = staticCache.get(file);
  if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return hit.data;
  const data = readFileSync(file);
  staticCache.set(file, { mtimeMs, size, data });
  return data;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res
    .writeHead(status, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "content-length": String(Buffer.byteLength(text)) })
    .end(text);
}

async function readJson(req: IncomingMessage, most: number): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = (await readBody(req, most)).toString("utf8").trim();
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw new ReviewError(413, "Request body too large.");
    throw error;
  }
  if (text === "") return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ReviewError(400, "The body is not JSON.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ReviewError(400, "The body is a JSON object.");
  return value as Record<string, unknown>;
}
