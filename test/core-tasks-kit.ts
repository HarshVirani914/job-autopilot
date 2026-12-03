// A core opened in process over a sourced run, with a clock the test moves: for what a fixed
// server clock cannot show, such as a lease running out. Sourcing reads a fixture board.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { parse, stringify } from "yaml";

import { openCore, type Core, type CoreOptions, type ModelWatch, type Who } from "../src/core/core.ts";
import type { PageBrowser } from "../src/applying/page.ts";
import { openCoreDatabase } from "../src/core/db.ts";
import { openSettings } from "../src/settings/open.ts";
import { makeReady, MODEL_ENV } from "./core-kit.ts";
import { NOW, PROFILE, SEARCH } from "./fixture-boards.ts";
import { FixtureServer } from "./fixture-server.ts";

/** A posting as an agent reads it, for the fake CV commands. */
export const FRONT_MATTER = {
  city: "Nuremberg",
  work_mode: "hybrid",
  role_type: "werkstudent",
  hours_per_week: 20,
  start: "asap",
  duration_months: null,
  german_required: "B2",
  english_required: "C1",
  posting_language: "en",
  must_haves: ["Python experience", "Works well in a team", "Kubernetes in production"],
  nice_to_haves: ["PyTorch"],
  responsibilities: ["Build ML pipelines"],
  screener: { who: "Tech lead", worries: ["Can they ship Python on day one?"] },
  contact: null,
};

export interface TaskKit {
  give(command: string, input?: Record<string, unknown>, who?: Who): Promise<Record<string, any>>;
  /** Starts the pipeline's own work; the function returned halts it. */
  orchestrate(): () => Promise<void>;
  /** Spoils the stored posting of a job, so that its task cannot be handed out; no command can. */
  breakPosting(jobId: string): void;
  /** What the browser guard is told of an Easy Apply in hand. */
  easyApplyHold(): ReturnType<Core["easyApplyHold"]>;
  /** Lets the pipeline work until the open run has sourced. */
  sourced(): Promise<void>;
  /** Moves the clock on by this many minutes. */
  pass(minutes: number): void;
  /** Lets the pipeline work by itself until the job is in this state, and returns its record. */
  settle(jobId: string, state: string): Promise<Record<string, any>>;
  /** The environment the core reads, which a test may change. */
  env: Record<string, string>;
  data: string;
  /** The core now open. */
  readonly core: Core;
  /** Closes the core and opens another over the same directory. */
  reopen(): void;
}

export async function tailoringCore(t: TestContext, options: { batch?: number; env?: Record<string, string>; browser?: PageBrowser; model?: ModelWatch; notify?: CoreOptions["notify"]; vault?: CoreOptions["vault"]; mail?: CoreOptions["mail"]; portal?: { site: "linkedin" | "xing"; postings: Record<string, unknown>[]; alsoRead?: { system: string; board: string }[] } } = {}): Promise<TaskKit> {
  const dir = mkdtempSync(join(tmpdir(), "otium-tasks-"));
  const data = join(dir, "data");
  makeReady(data);
  const greenhouse = new FixtureServer();
  const search = join(dir, "search.yml");
  const { portal } = options;
  const read = portal ? { sources: portal.alsoRead ?? [], job_boards: { sites: [portal.site], keywords: ["AI Engineer"], location: "Deutschland" } } : { sources: [{ system: "greenhouse", board: "scored" }] };
  writeFileSync(search, stringify({ ...(parse(readFileSync(SEARCH, "utf8")) as Record<string, unknown>), ...read, batch_size: options.batch ?? 2 }));
  if (portal) writeFileSync(join(dir, "board-sessions.json"), JSON.stringify({ [portal.site]: { status: "logged-in", checkedAt: NOW } }));
  const env: Record<string, string> = {
    ...MODEL_ENV,
    AUTOPILOT_PIPELINE_TOKEN: "t".repeat(64),
    AUTOPILOT_DATA: data,
    AUTOPILOT_SEARCH: search,
    AUTOPILOT_PIPELINE: new URL("./fixtures/pipeline.yml", import.meta.url).pathname,
    AUTOPILOT_COMPANIES: join(dir, "companies.yml"),
    AUTOPILOT_ENV_FILE: join(dir, "autopilot.env"),
    AUTOPILOT_GREENHOUSE_API: `${await greenhouse.start()}/v1`,
    AUTOPILOT_PROFILE: PROFILE,
    AUTOPILOT_STAGING: join(dir, "staging"),
    AUTOPILOT_PROOF: join(dir, "proof"),
    ...options.env,
  };
  openSettings(env, dir).close();
  let clock = Date.parse(NOW);
  const open = (): Core => openCore(data, () => new Date(clock), { env, stateDb: join(dir, "state.db"), collected: join(dir, "collected.json.gz"), boardSessions: join(dir, "board-sessions.json"), browser: options.browser, model: options.model, notify: options.notify, vault: options.vault, mail: options.mail });
  let core = open();
  t.after(async () => {
    core.close();
    greenhouse.reset();
    await greenhouse.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const give: TaskKit["give"] = (command, input = {}, who = "agent:a") => core.give(command, input, who) as Promise<Record<string, any>>;
  const sourced = async (): Promise<void> => {
    const halt = core.orchestrate(20);
    let state: string | undefined;
    let reading = portal !== undefined;
    for (const end = Date.now() + 20_000; Date.now() < end && (state === undefined || state === "sourcing"); await sleep(20)) {
      state = (await give("get_status"))["sourcing"]?.state;
      if (!reading || state !== "sourcing") continue;
      const task = (await give("next_task", {}, "agent:reader"))["task"];
      if (task?.kind !== "read_portal") continue;
      await give("record_portal_postings", { task_id: task.id, postings: portal?.postings }, "agent:reader");
      await give("report_portal", { task_id: task.id, outcome: "done" }, "agent:reader");
      reading = false;
    }
    await halt();
    assert.ok(state === "done" || state === "batch_full", `sourcing: ${state}`);
  };
  await give("start_run");
  await sourced();
  return {
    give,
    sourced,
    easyApplyHold: () => core.easyApplyHold(),
    get core() {
      return core;
    },
    orchestrate: () => core.orchestrate(20),
    breakPosting(jobId) {
      const db = openCoreDatabase(data);
      db.prepare("UPDATE core_postings SET posting = '{' WHERE job = ?").run(Number(jobId.slice(4)));
      db.close();
    },
    env,
    data,
    pass: (minutes) => void (clock += minutes * 60_000),
    async settle(jobId, want) {
      const stop = core.orchestrate(20);
      try {
        let record = await give("get_job", { job_id: jobId });
        for (const end = Date.now() + 20_000; Date.now() < end && record["progress"].state !== want; record = await give("get_job", { job_id: jobId })) await sleep(20);
        assert.equal(record["progress"].state, want, JSON.stringify(record["progress"]));
        return record;
      } finally {
        await stop();
      }
    },
    reopen() {
      core.close();
      core = open();
    },
  };
}
