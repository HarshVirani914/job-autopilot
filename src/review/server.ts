// The review UI's server (issue #24): a small JSON API over the state database, plus the
// built web app (web/dist) as static files. Local only: it listens on loopback or the
// internal Docker network, answers only to the host names it is reached by, and takes
// actions only from its own page (JSON bodies, same origin), so a website open in
// The user's browser cannot press Stop or Done for them. It never reads the vault. The one
// secret it touches is the chat's API keys (keys.ts): set into the Keychain from Settings,
// read only to call that provider, never sent back to the page.
//
//   GET  /api/queue                    the run, the held job and the needs-you queue
//   GET  /api/jobs/:id/screenshot      the flag's screenshot (PNG)
//   GET  /api/documents?run=           each drafted job of a run with its PDFs (#106), read only
//   GET  /api/documents/:id/:file?run= one of those PDFs, shown inline
//   POST /api/jobs/:id/resolve         take the job's tab over (see handoff.ts)
//   POST /api/jobs/:id/done            hand it back; the agent finishes from the current page
//   POST /api/stop                     stop the run
//
// The morning review (#25):
//   GET  /api/summary[?run=id]         a run's summary (the latest by default) and the runs
//   GET  /api/provisional              provisional library items waiting for the user
//   POST /api/provisional/:id          {action: approve|reject, en?, de?}: the promote module (src/cv/provisional.ts)
//   GET  /api/queued                   jobs the gate queued, with the user's decisions
//   POST /api/queued/:id/approve|skip  approved jobs go out on a later night's run
//   GET  /api/answers                  answers.yml and the flagged questions it lacks
//   POST /api/answers                  {question, answer, id?}: saves into answers.yml
//   GET  /api/history                  tracker rows, employer replies, provisional decisions
//   POST /api/history/status           {folder, status}: set a tracker row's status
//   GET  /api/vault                    how to open the vault on the Mac (no secret ever)
//
// The dashboard chat (v2, chat.ts):
//   GET  /api/chat                     the conversation, its agent or model, and the answer being written
//   GET  /api/chat/options             the agents on this Mac and the API models to choose from
//   POST /api/chat                     {message, target}: one turn, streamed as a UI message stream
//   POST /api/chat/stop | /api/chat/new
//   GET  /api/keys                     whether each provider's API key is set (never the key)
//   POST /api/keys                     {provider, key | null}: set or remove one, in the Keychain

import { readSchedule, runsView, saveSettings, setSchedule, settingsView, startRun, tonightView, type ControlConfig } from "./control.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve as resolvePath, sep } from "node:path";

import { StateError, type RunStore } from "../pipeline/store.ts";
import { setStatus } from "../gate/tracker.ts";
import { done, queue, remove, resolve, screenshotPath, stop } from "./handoff.ts";
import {
  answersView,
  decideProvisional,
  decideQueued,
  history,
  setTrackerStatus,
  provisionalItems,
  queuedJobs,
  ReviewError,
  saveAnswer,
  VAULT_VIEW,
  type MorningConfig,
} from "./morning.ts";
import { touchActivity } from "../pipeline/activity.ts";
import { applyNow, applyNowState, type ApplyNowConfig, type ApplyNowState } from "./apply-now.ts";
import { documentFile, documentsView } from "./documents.ts";
import { buildSummary } from "./summary.ts";
import { vaultAccounts, vaultLogin, vaultUpdate, type VaultAccess } from "./vault-view.ts";
import type { TabControl } from "./tabs.ts";
import type { DashboardChat } from "./chat.ts";
import { KeyError } from "./keys.ts";

export interface ReviewOptions {
  store: RunStore;
  tabs: TabControl | null;
  /** A remote view of the browser (noVNC), when there is one; empty when Chrome runs on the Mac. */
  novncUrl: string;
  /** Flag screenshots are served only from inside this folder (the proof folder). */
  proofDir: string;
  /** The built web app; null serves the API only. */
  staticDir: string | null;
  /** Host names (without port) the server answers to, besides localhost and 127.0.0.1. */
  hosts?: string[];
  /** The morning review's files and commands; without it those views answer 503. */
  morning?: MorningConfig;
  /** The portal accounts' vault, opened only when the user asks; without it the Vault page answers 503. */
  vault?: VaultAccess;
  /** How Apply now starts Hermes (#102); without it Apply now is refused. */
  applyNow?: ApplyNowConfig;
  /** The dashboard's run control, schedule and settings (v2); without it those routes answer 503. */
  control?: ControlConfig;
  /** The dashboard chat and the API keys it uses; without it those routes answer 503. */
  chat?: DashboardChat;
  now?: () => Date;
  /** How long a running run must show no movement before Apply now may carry it on (default 10 minutes). */
  idleMs?: number;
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

  if (path.startsWith("/api/")) {
    touchActivity();
    let body: Record<string, unknown> = {};
    if (method === "POST") {
      const refusal = crossSite(req);
      if (refusal) return send(res, 403, { error: refusal });
      body = await readJson(req);
    } else if (method !== "GET") {
      return send(res, 405, { error: "Method not allowed." });
    }
    if (path === "/api/chat" || path.startsWith("/api/chat/") || path === "/api/keys") {
      const chat = opts.chat;
      if (!chat) throw new ReviewError(503, "The chat is not configured on this server.");
      if (method === "GET" && path === "/api/chat") return send(res, 200, chat.view());
      if (method === "GET" && path === "/api/chat/options") return send(res, 200, await chat.options());
      if (method === "POST" && path === "/api/chat") return chat.send(body, res);
      if (method === "POST" && path === "/api/chat/stop") return send(res, 200, chat.stop());
      if (method === "POST" && path === "/api/chat/new") return send(res, 200, chat.reset());
      if (method === "GET" && path === "/api/keys") return send(res, 200, chat.keys());
      if (method === "POST" && path === "/api/keys") {
        try {
          return send(res, 200, chat.setKey(body["provider"], body["key"]));
        } catch (error) {
          if (error instanceof KeyError) throw new ReviewError(400, error.message);
          throw error;
        }
      }
      return send(res, 404, { error: "Not found." });
    }
    const job = /^\/api\/jobs\/([^/]+)\/(screenshot|resolve|done|remove)$/.exec(path);
    if (method === "GET" && path === "/api/queue") return send(res, 200, { ...queue(opts.store), novncUrl: opts.novncUrl });
    if (method === "GET" && job?.[2] === "screenshot") return screenshot(opts, decodeURIComponent(job[1] ?? ""), res);
    const doc = /^\/api\/documents\/([^/]+)\/([^/]+)$/.exec(path);
    if (method === "GET" && doc) {
      const data = documentFile(opts.store, opts.morning?.dataDir ?? null, url.searchParams.get("run"), decodeURIComponent(doc[1] ?? ""), decodeURIComponent(doc[2] ?? ""));
      res
        .writeHead(200, {
          // The app's CSP would keep the browser's PDF viewer from drawing the file.
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "cache-control": "no-store",
          "content-type": "application/pdf",
          "content-disposition": "inline",
          "content-length": String(data.length),
        })
        .end(data);
      return;
    }
    if (method === "GET" && path === "/api/documents") {
      return send(res, 200, documentsView(opts.store, opts.morning?.dataDir ?? null, url.searchParams.get("run")));
    }
    if (method === "POST" && job?.[2] === "resolve") {
      return send(res, 200, { ...(await resolve(opts.store, opts.tabs, decodeURIComponent(job[1] ?? ""))), novncUrl: opts.novncUrl });
    }
    if (method === "POST" && job?.[2] === "remove") {
      const cfg = opts.morning;
      const skip = cfg?.dataDir
        ? (folder: string) => setStatus({ dataDir: cfg.dataDir as string }, folder, "Skipped")
        : null;
      return send(res, 200, remove(opts.store, skip, decodeURIComponent(job[1] ?? "")));
    }
    if (method === "POST" && job?.[2] === "done") {
      const note = body["note"];
      if (note !== undefined && note !== null && typeof note !== "string") throw new ReviewError(400, "note is text.");
      return send(res, 200, await done(opts.store, opts.tabs, decodeURIComponent(job[1] ?? ""), note ?? null));
    }
    if (method === "GET" && path === "/api/vault/accounts") return send(res, 200, await vaultAccounts(opts.vault ?? null));
    if (method === "POST" && path === "/api/vault/login") return send(res, 200, await vaultLogin(opts.vault ?? null, body["site"]));
    if (method === "POST" && path === "/api/vault/update") return send(res, 200, await vaultUpdate(opts.vault ?? null, body));
    if (method === "POST" && path === "/api/stop") return send(res, 200, { run: stop(opts.store) });
    const clock = opts.now ?? (() => new Date());
    if (method === "GET" && path === "/api/status") return send(res, 200, liveStatus(opts.store, opts.applyNow ?? null, clock, opts.idleMs));
    if (method === "POST" && path === "/api/apply-now") {
      const started = applyNow(opts.store, opts.applyNow ?? null, clock, opts.idleMs);
      return send(res, 200, { ...started, status: liveStatus(opts.store, opts.applyNow ?? null, clock, opts.idleMs) });
    }
    const control = await controlRoute(opts, method, path, body);
    if (control !== undefined) return send(res, 200, control);
    const morning = await morningRoute(opts, method, path, url, body);
    if (morning !== undefined) return send(res, 200, morning);
    return send(res, 404, { error: "Not found." });
  }

  if (method !== "GET" && method !== "HEAD") return send(res, 405, { error: "Method not allowed." });
  return serveStatic(opts.staticDir, path, res);
}

/** The dashboard's control routes (v2): Tonight, History, run start, schedule and settings. */
async function controlRoute(opts: ReviewOptions, method: string, path: string, body: Record<string, unknown>): Promise<unknown> {
  if (!/^\/api\/(tonight|runs|run\/start|schedule|settings)$/.test(path)) return undefined;
  const now = (opts.now ?? (() => new Date()))();
  if (method === "GET" && path === "/api/runs") return runsView(opts.store, now);
  if (method === "POST" && path === "/api/run/start") return startRun(opts.store, opts.applyNow ?? null, body["mode"], now);
  const cfg = opts.control;
  if (!cfg) throw new ReviewError(503, "Run control is not configured on this server.");
  if (method === "GET" && path === "/api/tonight") return tonightView(opts.store, cfg, opts.applyNow ?? null, now);
  if (method === "GET" && path === "/api/schedule") return { schedule: readSchedule(cfg.launchAgents) };
  if (method === "POST" && path === "/api/schedule") return setSchedule(cfg, body);
  if (method === "GET" && path === "/api/settings") return settingsView(cfg);
  if (method === "POST" && path === "/api/settings") return saveSettings(cfg, body);
  return undefined;
}

/** The morning review's routes (#25): the answer, or undefined when no route matches. */
async function morningRoute(
  opts: ReviewOptions,
  method: string,
  path: string,
  url: URL,
  body: Record<string, unknown>,
): Promise<unknown> {
  const store = opts.store;
  const now = opts.now ?? (() => new Date());
  if (method === "GET" && path === "/api/vault") return VAULT_VIEW;
  if (method === "GET" && path === "/api/summary") {
    const runs = store.runs();
    const wanted = url.searchParams.get("run");
    const run = wanted ? runs.find((r) => r.id === wanted) : runs[0];
    if (wanted && !run) throw new ReviewError(404, `No run ${wanted}.`);
    return {
      runs: runs.map((r) => ({ id: r.id, startedAt: r.startedAt, status: r.status, dryRun: r.dryRun })),
      summary: run ? buildSummary(store, run, now()) : null,
    };
  }
  const isMorning = /^\/api\/(provisional|queued|answers|history)(\/|$)/.test(path);
  if (!isMorning) return undefined;
  const cfg = opts.morning;
  if (!cfg) throw new ReviewError(503, "The morning review is not configured on this server.");
  if (method === "GET" && path === "/api/provisional") return { items: provisionalItems(store, cfg) };
  const prov = /^\/api\/provisional\/([^/]+)$/.exec(path);
  if (method === "POST" && prov) {
    const action = body["action"];
    if (action !== "approve" && action !== "reject") throw new ReviewError(400, "action is approve or reject.");
    const text = (k: string): string | undefined => {
      const v = body[k];
      if (v === undefined || v === null) return undefined;
      if (typeof v !== "string") throw new ReviewError(400, `${k} is text.`);
      return v;
    };
    const en = text("en");
    const de = text("de");
    return decideProvisional(store, cfg, decodeURIComponent(prov[1] ?? ""), {
      action,
      ...(en === undefined ? {} : { en }),
      ...(de === undefined ? {} : { de }),
    });
  }
  if (method === "GET" && path === "/api/queued") return { items: queuedJobs(store) };
  const q = /^\/api\/queued\/([^/]+)\/(approve|skip)$/.exec(path);
  if (method === "POST" && q) {
    return { item: decideQueued(store, cfg, decodeURIComponent(q[1] ?? ""), q[2] === "approve" ? "approved" : "skipped") };
  }
  if (method === "GET" && path === "/api/answers") return answersView(store, cfg);
  if (method === "POST" && path === "/api/answers") {
    const { question, answer, id } = body;
    if (typeof question !== "string" || typeof answer !== "string") throw new ReviewError(400, "question and answer are text.");
    if (id !== undefined && typeof id !== "string") throw new ReviewError(400, "id is text.");
    return saveAnswer(cfg, { question, answer, ...(typeof id === "string" && id.trim() ? { id } : {}) });
  }
  if (method === "GET" && path === "/api/history") return history(store, cfg);
  if (method === "POST" && path === "/api/history/status") return setTrackerStatus(store, cfg, body);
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

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new ReviewError(413, "Request body too large.");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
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

/** What the review UI shows live (#102): the run, its job counts, the job being applied to, and Apply now. */
export interface LiveStatus {
  run: { id: string; phase: string; status: string; dryRun: boolean; applyOnly: boolean; stopReason: string | null } | null;
  counts: Record<string, number>;
  applying: { id: string; company: string | null; title: string | null; page: string | null; step: string | null; at: string | null; handedBack: boolean }[];
  applyNow: ApplyNowState;
}

export function liveStatus(store: RunStore, cfg: ApplyNowConfig | null, now: () => Date = () => new Date(), idleMs?: number): LiveStatus {
  const run = store.latestRun() ?? null;
  const jobs = run ? store.jobs(run.id) : [];
  const counts: Record<string, number> = {};
  for (const j of jobs) counts[j.state] = (counts[j.state] ?? 0) + 1;
  const applying = jobs
    .filter((j) => j.state === "applying")
    .map((j) => {
      const app = store.application(j.id);
      const last = app?.steps.at(-1);
      return {
        id: j.id,
        company: j.company,
        title: j.title,
        page: last?.url ?? app?.applyUrl ?? null,
        step: last?.note ?? null,
        at: last?.at ?? app?.claimedAt ?? null,
        handedBack: app?.handoff != null,
      };
    });
  return {
    run: run && { id: run.id, phase: run.phase, status: run.status, dryRun: run.dryRun, applyOnly: run.applyOnly, stopReason: run.stopReason },
    counts,
    applying,
    applyNow: applyNowState(store, cfg, now, idleMs),
  };
}
