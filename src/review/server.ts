// The review UI's server: a small JSON API over the state database, plus the built web app (web/dist)
// as static files. Local only: it listens on loopback, answers only to the host names it is reached
// by, and takes actions only from its own page (JSON bodies, same origin), so a website open in the
// user's browser cannot press Stop or Done for them. It never reads the vault and holds no secret.
//
//   GET  /api/queue                    the run, the held job and the needs-you queue
//   GET  /api/jobs/:id/screenshot      the flag's screenshot (PNG)
//   GET  /api/documents?run=           each drafted job of a run with its PDFs, read only
//   GET  /api/documents/:id/:file?run= one of those PDFs, shown inline
//   POST /api/jobs/:id/resolve         take the job's tab over (see handoff.ts)
//   POST /api/jobs/:id/done            hand it back; the agent finishes from the current page
//   GET|POST /api/loop                 keep going: run after run, with pauses, until stopped
//   POST /api/stop                     stop the run
//   GET  /api/core/commands            the core's command list
//   POST /api/core/commands/:name      give one; the body is its input
//
// The morning review:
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

import { Refusal, type Core } from "../core/core.ts";
import type { ControlConfig } from "./control-config.ts";
import { readSchedule, setSchedule } from "./schedule.ts";
import { listEndpointModels, saveMail, saveModel, secretsView, testMail, testModel } from "./connections.ts";
import { modelContext, saveSettings, settingsView } from "./settings.ts";
import { changeSecret, secretsStatus } from "./secrets-api.ts";
import { applySettings, previewSettings, settingsHistory, settingsOverview } from "./settings-api.ts";
import { runsView, startRun, tonightView } from "./tonight.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve as resolvePath, sep } from "node:path";

import { StateError, type RunStore } from "../pipeline/store.ts";
import { AgentSetupError } from "./agents.ts";
import { setStatus } from "../tracker/tracker.ts";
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
import { loopView, setLoop, tickLoop } from "./loop.ts";
import { applyNow, applyNowState, type ApplyNowConfig, type ApplyNowState } from "./apply-now.ts";
import { documentFile, documentsView } from "./documents.ts";
import { buildSummary } from "./summary.ts";
import { vaultAccounts, vaultLogin, vaultUpdate, type VaultAccess } from "./vault-view.ts";
import type { TabControl } from "./tabs.ts";
import { BodyTooLargeError, readBody } from "../util/http.ts";

export interface ReviewOptions {
  store: RunStore;
  /** The new core, whose commands are served under /api/core; without it those routes are not found. */
  core?: Core;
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
  /** How Apply now starts Hermes; without it Apply now is refused. */
  applyNow?: ApplyNowConfig;
  /** The dashboard's run control, schedule and settings; without it those routes answer 503. */
  control?: ControlConfig;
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
      if (error instanceof Refusal) return send(res, 409, { error: error.message });
      if (error instanceof StateError) return send(res, 409, { error: error.message });
      if (error instanceof AgentSetupError) return send(res, 409, { error: error.message });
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
      // One upload carries a whole document, written as base64.
      body = await readJson(req, path === "/api/core/commands/upload_document" ? 15 * 1024 * 1024 : 64 * 1024);
    } else if (method !== "GET") {
      return send(res, 405, { error: "Method not allowed." });
    }
    if (opts.core && method === "GET" && path === "/api/core/commands") return send(res, 200, { commands: opts.core.commands("dashboard") });
    const command = /^\/api\/core\/commands\/([^/]+)$/.exec(path);
    if (opts.core && method === "POST" && command) return send(res, 200, await opts.core.give(decodeURIComponent(command[1] ?? ""), body, "dashboard"));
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
        ? (folder: string) => setStatus(cfg.dataDir as string, folder, "Skipped")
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
    const control = await controlRoute(opts, method, path, url, body);
    if (control !== undefined) return send(res, 200, control);
    const morning = await morningRoute(opts, method, path, url, body);
    if (morning !== undefined) return send(res, 200, morning);
    return send(res, 404, { error: "Not found." });
  }

  if (method !== "GET" && method !== "HEAD") return send(res, 405, { error: "Method not allowed." });
  return serveStatic(opts.staticDir, path, res);
}

/** The dashboard's control routes: Tonight, History, run start, schedule and settings. */
async function controlRoute(opts: ReviewOptions, method: string, path: string, url: URL, body: Record<string, unknown>): Promise<unknown> {
  if (!/^\/api\/(tonight|runs|run\/start|schedule|settings|settings\/context|settings\/secrets|secrets|secrets\/set|secrets\/delete|secrets\/rotate|settings\/all|settings\/preview|settings\/apply|settings\/history|settings\/model|settings\/mail|model\/list|model\/test|mail\/test|loop)$/.test(path)) return undefined;
  const now = (opts.now ?? (() => new Date()))();
  if (method === "GET" && path === "/api/runs") return runsView(opts.store, now);
  if (method === "POST" && path === "/api/run/start") return startRun(opts.store, opts.applyNow ?? null, body["mode"], now);
  if (path === "/api/loop") {
    const dir = opts.applyNow?.servicesDir;
    if (!dir) throw new ReviewError(503, "Keep going is not set up on this server.");
    if (method === "GET") return loopView(dir, now);
    if (method === "POST") {
      setLoop(dir, body, now);
      // Act at once: turning it on starts the first run without waiting for the next tick.
      if (opts.control) tickLoop({ store: opts.store, apply: opts.applyNow ?? null, dir, now: () => now });
      return loopView(dir, now);
    }
    return undefined;
  }
  const cfg = opts.control;
  if (!cfg) throw new ReviewError(503, "Run control is not configured on this server.");
  if (method === "GET" && path === "/api/tonight") return tonightView(opts.store, cfg, opts.applyNow ?? null, now);
  if (method === "GET" && path === "/api/schedule") return { schedule: readSchedule(cfg.launchAgents) };
  if (method === "POST" && path === "/api/schedule") return setSchedule(cfg, body);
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

/** The morning review's routes: the answer, or undefined when no route matches. */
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
    const runs = store.lifecycle.runs();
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

/** What the review UI shows live: the run, its job counts, the job being applied to, and Apply now. */
export interface LiveStatus {
  run: { id: string; phase: string; status: string; dryRun: boolean; applyOnly: boolean; stopReason: string | null } | null;
  counts: Record<string, number>;
  applying: { id: string; company: string | null; title: string | null; page: string | null; step: string | null; at: string | null; handedBack: boolean }[];
  applyNow: ApplyNowState;
}

export function liveStatus(store: RunStore, cfg: ApplyNowConfig | null, now: () => Date = () => new Date(), idleMs?: number): LiveStatus {
  const run = store.latestRun() ?? null;
  const counts = run ? store.jobs.stateCounts(run.id) : {};
  const applying = run ? store.applications.applyingJobs(run.id) : [];
  return {
    run: run && { id: run.id, phase: run.phase, status: run.status, dryRun: run.dryRun, applyOnly: run.applyOnly, stopReason: run.stopReason },
    counts,
    applying,
    applyNow: applyNowState(store, cfg, now, idleMs),
  };
}
