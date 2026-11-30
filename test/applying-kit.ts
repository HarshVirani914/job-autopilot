// Shared setup for the applying tests: a run drafted through the cv commands and gated
// (every job released) up to phase applying, and short ways to play the browser agent.

import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdtempSync, openAsBlob, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { generateX25519Identity } from "age-encryption";
import { parse, stringify } from "yaml";

import type { DiscoveryKit } from "./discovery-kit.ts";
import { FakeBrowser } from "./fake-browser.ts";
import type { ToolResult } from "./harness.ts";
import { Tracker, trackerDb, type TrackerEntry } from "../src/tracker/tracker.ts";

const RESUMES = new URL("./fixtures/resumes/", import.meta.url).pathname;
const DOCUMENTS = new URL("./fixtures/documents/", import.meta.url).pathname;
const DOCUMENTS_CONFIG = new URL("./fixtures/documents.yml", import.meta.url).pathname;
const ANSWERS = new URL("./fixtures/answers.yml", import.meta.url).pathname;
const NODE_MODULES = new URL("../node_modules", import.meta.url).pathname;

// A 1×1 PNG, standing in for the browser's screenshots.
export const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

export interface Handed {
  job: {
    id: string;
    system: string;
    applyUrl: string;
    folder: string | null;
    roleType: string | null;
    attempts: number;
    submitClickedAt: string | null;
    openCheck: { status: string; detail: string } | null;
  } | null;
  resumed: boolean;
  runbook: {
    system: string;
    stepCap: number;
    success: { urlPattern: string | null; pageStates: { attribute: string; value: string }[] };
    uploadOrder: string[];
    submitButton: string[];
    captcha: string[];
  } | null;
  staging: { documents: { id: string; name: string; path: string }[]; warnings?: string[]; anlagen: { path: string }; letter: { text: string } | null } | null;
  personal: { field: string; status: string; value: string | null }[];
  setAside: { id: string; state: string; reason: string }[];
  wait: { reason: string; detail: string } | null;
  /** An open tab that already shows the job. */
  tab: { index: number; url: string; current: boolean } | null;
}

/**
 * The applying agent's browser: a fake Playwright MCP behind the pipeline's browser
 * proxy. `show` plays the agent opening a page, so the pipeline can take its proof from
 * it; the agent never sends the page or a screenshot.
 */
export class AgentBrowser {
  readonly fake: FakeBrowser;
  readonly proxy: string;
  #client: Client | null = null;

  constructor(fake: FakeBrowser, proxy: string) {
    this.fake = fake;
    this.proxy = proxy;
  }

  /** Calls a Playwright MCP tool through the proxy, as the agent harness does. */
  async call(name: string, args: Record<string, unknown> = {}): Promise<string> {
    if (!this.#client) {
      this.#client = new Client({ name: "agent", version: "0" });
      await this.#client.connect(new StreamableHTTPClientTransport(new URL(this.proxy)));
    }
    const res = (await this.#client.callTool({ name, arguments: args })) as { content: { type: string; text?: string }[] };
    return res.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
  }

  /** Opens `url` in the agent's tab; the page shows `html`. */
  async show(url: string, html: string): Promise<void> {
    await this.call("browser_navigate", { url });
    this.fake.html = html;
  }

  async close(): Promise<void> {
    await this.#client?.close().catch(() => undefined);
    await this.fake.close();
  }
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export interface Setup {
  resumes: string;
  proof: string;
  staging: string;
  answers: string;
}

export function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The test answer bank plus approved answers for the questions of the mock site's forms. */
function answersFor(dir: string): string {
  const doc = parse(readFileSync(ANSWERS, "utf8")) as { answers: unknown[] };
  doc.answers.push(
    { id: "work-authorization", questions: ["Are you legally authorized to work in Germany?"], answer: "Yes" },
    { id: "earliest-start", questions: ["What is your notice period or earliest start date?"], answer: "Two weeks" },
    { id: "salary", questions: ["What are your salary expectations (EUR per year)?"], answer: "Negotiable" },
    { id: "how-heard", questions: ["How did you hear about this job?"], answer: "Company website" },
  );
  const path = join(dir, "answers.yml");
  writeFileSync(path, stringify(doc));
  return path;
}

/** The server environment for drafting and applying: a copy of the Resumes fixture, documents, staging, answers and proof folders. */
export function applyingEnv(t: TestContext): { env: Record<string, string>; setup: Setup } {
  const resumes = tempDir(t, "autopilot-resumes-");
  cpSync(RESUMES, resumes, { recursive: true });
  symlinkSync(NODE_MODULES, join(resumes, "node_modules"));
  const root = tempDir(t, "autopilot-apply-");
  const documents = join(root, "documents");
  cpSync(DOCUMENTS, documents, { recursive: true });
  const proof = join(root, "proof");
  const staging = join(root, "staging");
  const answers = answersFor(root);
  return {
    env: {
      AUTOPILOT_RESUMES: resumes,
      AUTOPILOT_DOCUMENTS: documents,
      AUTOPILOT_DOCUMENTS_CONFIG: DOCUMENTS_CONFIG,
      AUTOPILOT_STAGING: staging,
      AUTOPILOT_ANSWERS: answers,
      AUTOPILOT_PROOF: proof,
    },
    setup: { resumes, proof, staging, answers },
  };
}

/**
 * Starts a run with `env` (the AUTOPILOT_{SYSTEM}_BOARDS origins), discovers through
 * `discover`, drafts `jobs` jobs through the cv commands, gates them (all are released)
 * and moves to phase applying.
 */
export async function applyingRun(
  t: TestContext,
  kit: DiscoveryKit,
  opts: {
    env: Record<string, string>;
    discover: () => Promise<unknown>;
    jobs: number;
    dryRun?: boolean;
    queued?: number;
    failedDrafts?: number;
    /** The last this many drafts get fit verdict fix-first, so the gate queues them for the user. */
    fixFirst?: number;
    /** false: every draft records that the form takes no cover letter (cover_letter false). */
    coverLetter?: boolean;
    /** Plays the browser agent in phase selection, after select_jobs: it follows board jobs to their application forms. */
    route?: (browser: AgentBrowser) => Promise<void>;
  },
): Promise<Setup & { browser: AgentBrowser }> {
  const { env, setup } = applyingEnv(t);
  const { resumes, proof, staging, answers } = setup;
  const fake = new FakeBrowser();
  await fake.start();
  const port = await freePort();
  const browser = new AgentBrowser(fake, `http://127.0.0.1:${port}/mcp`);
  t.after(() => browser.close());
  await kit.startServer({
    // The browser proxy reads the vault's passwords, so it needs a vault key.
    AUTOPILOT_VAULT: join(proof, "..", "vault", "vault.age"),
    AUTOPILOT_VAULT_KEY: await generateX25519Identity(),
    AUTOPILOT_BROWSER_UPSTREAM: fake.origin,
    AUTOPILOT_BROWSER_PROXY: `127.0.0.1:${port}`,
    ...env,
    ...opts.env,
  });
  await kit.ok("start_run", { dry_run: opts.dryRun ?? false });
  await kit.ok("complete_phase", { phase: "warm-up" });
  await opts.discover();
  await kit.ok("complete_phase", { phase: "discovery" });
  const failedDrafts = opts.failedDrafts ?? 0;
  await kit.ok("select_jobs", { limit: opts.jobs + failedDrafts });
  await opts.route?.(browser);
  await kit.ok("complete_phase", { phase: "selection" });
  for (let i = 0; i < opts.jobs; i++) await draft(kit, "drafter", i >= opts.jobs - (opts.fixFirst ?? 0) ? "fix-first" : "apply", opts.coverLetter ?? true);
  // Drafts that fail: their application folder exists, the job ends failed (retention cleans them up).
  for (let i = 0; i < failedDrafts; i++) {
    const handed = (await kit.ok("next_job", { agent: "drafter" }))["job"] as { id: string } | null;
    assert.ok(handed, "a job was handed out");
    await kit.ok("finish_draft", { agent: "drafter", job_id: handed.id, outcome: "failed", reason: "ats-check: the letter runs to two pages" });
  }
  const gated = (await kit.ok("gate_jobs"))["jobs"] as { state: string }[];
  assert.equal(gated.filter((g) => g.state === "released").length, opts.jobs - (opts.queued ?? 0));
  assert.equal(gated.filter((g) => g.state === "queued").length, opts.queued ?? 0);
  assert.equal(gated.length, opts.jobs);
  await kit.ok("complete_phase", { phase: "tailoring" });
  return { browser, resumes, proof, staging, answers };
}

/** Drafts the next selected job as `agent` through the cv commands, to drafted; returns its id. */
export async function draft(kit: DiscoveryKit, agent: string, verdict: "apply" | "fix-first" = "apply", coverLetter = true): Promise<string> {
  const handed = (await kit.ok("next_job", { agent }))["job"] as { id: string } | null;
  assert.ok(handed, "a job was handed out");
  const id = handed.id;
  await kit.ok("record_job_posting", {
    agent,
    job_id: id,
    ...(coverLetter ? {} : { cover_letter: false }),
    front_matter: {
      city: "Nuremberg",
      work_mode: "hybrid",
      role_type: "werkstudent",
      hours_per_week: 20,
      start: "asap",
      duration_months: null,
      german_required: "B2",
      english_required: "C1",
      posting_language: "en",
      must_haves: ["Python experience"],
      nice_to_haves: [],
      responsibilities: ["Build ML pipelines"],
      screener: { who: "Tech lead", worries: ["Python on day one?"] },
      contact: null,
    },
  });
  await kit.ok("run_cv", { agent, job_id: id, command: "fit" });
  await kit.ok("record_fit", {
    agent,
    job_id: id,
    judgements: [],
    verdict,
    reason: "Python covered.",
    ...(verdict === "fix-first" ? { fix_first: "Show a shipped ML pipeline" } : {}),
  });
  for (const command of ["select", "check-truth", "build", "ats-check"]) await kit.ok("run_cv", { agent, job_id: id, command });
  await kit.ok("finish_draft", { agent, job_id: id, outcome: "drafted" });
  return id;
}

export function refused(res: ToolResult, pattern: RegExp): void {
  assert.equal(res.isError, true, `expected a refusal, got ${res.text}`);
  assert.match(res.text, pattern);
}

/** What the browser does on Submit: posts the Greenhouse form with the staged CV, and follows the redirect. */
export async function submitForm(handed: Handed): Promise<{ url: string; page: string }> {
  assert.ok(handed.job && handed.staging);
  const cv = handed.staging.documents.find((d) => d.id === "cv");
  assert.ok(cv, "the CV is staged");
  const form = new FormData();
  for (const [name, value] of Object.entries({
    first_name: "Alex",
    last_name: "Muster",
    email: "applicant@example.test",
    phone: "+49 000 000000",
    question_work_authorization: "Yes",
    question_notice_period: "Two weeks",
  })) {
    form.set(name, value);
  }
  form.set("resume", await openAsBlob(cv.path, { type: "application/pdf" }), cv.name);
  const posted = await fetch(handed.job.applyUrl, { method: "POST", body: form, redirect: "manual" });
  const location = posted.headers.get("location");
  assert.ok(location, `the form redirects after Submit (HTTP ${posted.status})`);
  const url = new URL(location, handed.job.applyUrl).toString();
  const page = await (await fetch(url)).text();
  return { url, page };
}

/**
 * Makes the tracker database in `dataDir` read-only, so the next tracker write fails
 * ("attempt to write a readonly database"), and returns what undoes it. The database is
 * created (empty) when it does not exist yet.
 */
export function lockTracker(dataDir: string): () => void {
  Tracker.use(dataDir, () => undefined);
  const file = trackerDb(dataDir);
  // The pipeline process keeps the settings open in the same database, so its -wal and -shm files exist too.
  for (const f of [file, `${file}-wal`, `${file}-shm`]) if (existsSync(f)) chmodSync(f, 0o444);
  return () => {
    // SQLite gives the -wal and -shm files the database's mode, so a failed write leaves them read-only too.
    for (const f of [file, `${file}-wal`, `${file}-shm`]) if (existsSync(f)) chmodSync(f, 0o644);
  };
}

/** Every tracker row of a user data directory, as the tracker module reads them (archived ones too). */
export function trackerRows(dataDir: string): TrackerEntry[] {
  return Tracker.use(dataDir, (t) => t.list({ all: true }));
}
