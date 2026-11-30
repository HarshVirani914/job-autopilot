// The dashboard's control centre: Tonight, History, starting a night, the daily schedule and the
// settings, driven over the review UI's HTTP API as the web app drives it. The review UI runs as its
// own process; the schedule goes through the real launcher with a stand-in launchctl, and Hermes is a
// stub that records its arguments.

import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { RunStore } from "../src/pipeline/store.ts";
import { startReviewUi } from "./review-kit.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const T0 = Date.parse("2026-11-24T22:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000);

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-dashboard-"));
  const data = join(dir, "data");
  mkdirSync(data);
  copyFileSync(join(root, "examples/user-data/pipeline.yml"), join(data, "pipeline.yml"));
  copyFileSync(join(root, "search.yml"), join(dir, "search.yml"));
  writeFileSync(join(dir, "autopilot.env"), "AUTOPILOT_MAIL=imap\nAUTOPILOT_IMAP_HOST=imap.example.org\nAUTOPILOT_LISA_API=https://models.example.org/v1\nAUTOPILOT_LISA_MODELS=model-a,model-b\n");
  const argv = join(dir, "hermes-argv");
  const hermes = join(dir, "hermes");
  writeFileSync(hermes, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> '${argv}'; done\nsleep 5\n`, { mode: 0o755 });
  const launchctl = join(dir, "launchctl");
  writeFileSync(launchctl, `#!/bin/sh\necho "$*" >> '${join(dir, "launchctl.log")}'\n`, { mode: 0o755 });
  return {
    dir,
    db: join(dir, "state.db"),
    argv,
    env: {
      HOME: dir,
      AUTOPILOT_STATE_DB: join(dir, "state.db"),
      AUTOPILOT_DATA: data,
      AUTOPILOT_SEARCH: join(dir, "search.yml"),
      AUTOPILOT_ENV_FILE: join(dir, "autopilot.env"),
      AUTOPILOT_LAUNCH_AGENTS: join(dir, "LaunchAgents"),
      AUTOPILOT_LAUNCHCTL: launchctl,
      AUTOPILOT_HERMES_COMMAND: hermes,
      AUTOPILOT_SERVICES_DIR: join(dir, "services"),
      AUTOPILOT_NOW: at(20).toISOString(),
    },
  };
}

type Tonight = {
  run: { number: number; status: string; phase: string; dryRun: boolean; stages: { phase: string; seconds: number }[] } | null;
  capacity: number;
  canStart: { ok: boolean; reason: string | null };
  schedule: { time: string; mode: string; days: string[] } | null;
  nextAt: string | null;
};

test("Tonight shows the night's number, phase and time per stage; a night cannot start while one runs", async (t) => {
  const w = workspace();
  // Seeded through the store: the run tools need the whole pipeline server, and only the
  // run's phases and their times matter here.
  let clock = at(0);
  const store = new RunStore(w.db, () => clock);
  store.lifecycle.startRun(false);
  clock = at(5);
  store.lifecycle.completePhase("warm-up");
  store.close();

  const review = await startReviewUi(t, w.env);
  const tonight = await review.json<Tonight>("/api/tonight");
  assert.equal(tonight.run?.number, 1);
  assert.deepEqual([tonight.run?.status, tonight.run?.phase, tonight.run?.dryRun], ["running", "discovery", false]);
  assert.deepEqual(tonight.run?.stages.map((s) => [s.phase, s.seconds]), [["warm-up", 300], ["discovery", 900]]);
  assert.equal(tonight.capacity, 15, "batch_size from search.yml");
  assert.deepEqual(tonight.canStart, { ok: false, reason: "Night 1 is running; stop it first." });

  const refused = await review.post("/api/run/start", { mode: "live" });
  assert.equal(refused.status, 409);
  assert.equal(existsSync(w.argv), false, "Hermes was not started");

  const runs = await review.json<{ runs: { number: number; minutes: number }[] }>("/api/runs");
  assert.deepEqual(runs.runs.map((r) => [r.number, r.minutes]), [[1, 20]]);
});

test("Start runs a dry or live night through Hermes in the otium profile", async (t) => {
  const w = workspace();
  const review = await startReviewUi(t, w.env);
  assert.equal((await review.post("/api/run/start", { mode: "tonight" })).status, 400);
  const started = await review.post("/api/run/start", { mode: "dry" });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  for (let i = 0; i < 60 && !(existsSync(w.argv) && readFileSync(w.argv, "utf8").includes("now.")); i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(readFileSync(w.argv, "utf8").trimEnd().split("\n"), ["-p", "otium", "chat", "-Q", "-s", "otium-run", "-q", "Start a dry run now."]);
  const again = await review.post("/api/run/start", { mode: "live" });
  assert.equal(again.status, 409, "Hermes is still working");
});

test("the schedule is set, shown with the next start, and turned off, through the launcher's launchd job", async (t) => {
  const w = workspace();
  const review = await startReviewUi(t, w.env);
  assert.equal((await review.json<{ schedule: unknown }>("/api/schedule")).schedule, null);
  assert.equal((await review.post("/api/schedule", { time: "7pm", mode: "live" })).status, 400);

  const set = await review.post("/api/schedule", { time: "22:30", mode: "live" });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  const everyDay = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
  assert.deepEqual(set.data["schedule"], { time: "22:30", mode: "live", days: everyDay });
  assert.ok(existsSync(join(w.dir, "LaunchAgents/dev.otium.nightly.plist")));
  const tonight = await review.json<Tonight>("/api/tonight");
  assert.deepEqual(tonight.schedule, { time: "22:30", mode: "live", days: everyDay });
  assert.ok(tonight.nextAt && Date.parse(tonight.nextAt) > at(20).getTime(), "the next start is ahead");
  assert.deepEqual(tonight.canStart, { ok: true, reason: null });

  assert.equal((await review.post("/api/schedule", { time: "22:30", mode: "live", days: ["someday"] })).status, 400);
  assert.equal((await review.post("/api/schedule", { time: "22:30", mode: "live", days: [] })).status, 400);
  const weekdays = await review.post("/api/schedule", { time: "08:15", mode: "dry", days: ["fri", "mon", "wed"] });
  assert.equal(weekdays.status, 200, JSON.stringify(weekdays.data));
  assert.deepEqual(weekdays.data["schedule"], { time: "08:15", mode: "dry", days: ["mon", "wed", "fri"] });
  const weekly = await review.json<Tonight>("/api/tonight");
  const nextDay = new Date(weekly.nextAt ?? "").getDay();
  assert.ok([1, 3, 5].includes(nextDay), "the next start falls on one of the days");

  const off = await review.post("/api/schedule", { off: true });
  assert.equal(off.status, 200, JSON.stringify(off.data));
  assert.equal(off.data["schedule"], null);
  assert.match(readFileSync(join(w.dir, "launchctl.log"), "utf8"), /bootout gui\/\d+\/dev\.otium\.nightly/);
});

test("Settings reads search.yml, pipeline.yml and autopilot.env, saves titles and caps keeping comments, and refuses an invalid change whole", async (t) => {
  const w = workspace();
  const review = await startReviewUi(t, w.env);
  type Settings = {
    search: { titles: { en: string[] }; batchSize: number };
    pipeline: { pacing: { minGapSeconds: number; maxGapSeconds: number }; caps: Record<string, { applications: number | null }> };
    mail: { provider: string };
    model: { api: string; models: string[] };
  };
  const before = await review.json<Settings>("/api/settings");
  assert.equal(before.mail.provider, "imap");
  assert.deepEqual([before.model.api, before.model.models], ["https://models.example.org/v1", ["model-a", "model-b"]]);
  assert.equal(before.pipeline.caps["linkedin"]?.applications, 5);

  const saved = await review.post("/api/settings", {
    search: { titles: { en: ["Data Engineer", " Platform Engineer ", "Data Engineer"] }, batchSize: 12 },
    pipeline: { caps: { linkedin: { applications: 3 } } },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const after = saved.data as unknown as Settings;
  assert.deepEqual(after.search.titles.en, ["Data Engineer", "Platform Engineer"]);
  assert.equal(after.search.batchSize, 12);
  assert.equal(after.pipeline.caps["linkedin"]?.applications, 3);
  const pipelineText = readFileSync(join(w.dir, "data/pipeline.yml"), "utf8");
  assert.match(pipelineText, /# Per-site caps over the last 24 hours/, "comments are kept");

  const bad = await review.post("/api/settings", { pipeline: { pacing: { minGapSeconds: 90, maxGapSeconds: 10 } } });
  assert.equal(bad.status, 400);
  assert.match(String(bad.data["error"]), /pipeline\.yml/);
  assert.equal(readFileSync(join(w.dir, "data/pipeline.yml"), "utf8"), pipelineText, "the file is unchanged");
});

test("Settings saves silent mode and quiet hours at once, shows whether it is silent now, and refuses hours that start and end together", async (t) => {
  const w = workspace();
  const review = await startReviewUi(t, w.env);
  type Notifications = { silent: boolean; quietHours: { enabled: boolean; start: string; end: string }; silentNow: boolean };
  const read = async (): Promise<Notifications> => (await review.json<{ pipeline: { notifications: Notifications } }>("/api/settings")).pipeline.notifications;
  assert.deepEqual(await read(), { silent: false, quietHours: { enabled: false, start: "23:00", end: "08:00" }, silentNow: false });

  const on = await review.post("/api/settings", { pipeline: { notifications: { silent: true } } });
  assert.equal(on.status, 200, JSON.stringify(on.data));
  assert.equal((await read()).silentNow, true);
  assert.match(readFileSync(join(w.dir, "data/pipeline.yml"), "utf8"), /notifications:\n\s+silent: true/);

  const hours = await review.post("/api/settings", { pipeline: { notifications: { silent: false, quietHours: { enabled: true, start: "22:15", end: "07:45" } } } });
  assert.equal(hours.status, 200, JSON.stringify(hours.data));
  const saved = await read();
  assert.equal(saved.silent, false);
  assert.deepEqual(saved.quietHours, { enabled: true, start: "22:15", end: "07:45" });

  assert.equal((await review.post("/api/settings", { pipeline: { notifications: { quietHours: { start: "7am" } } } })).status, 400);
  const same = await review.post("/api/settings", { pipeline: { notifications: { quietHours: { start: "07:45", end: "07:45" } } } });
  assert.equal(same.status, 400);
  assert.match(String(same.data["error"]), /start and end must differ/);
  assert.deepEqual((await read()).quietHours, { enabled: true, start: "22:15", end: "07:45" }, "a refused change leaves the file as it was");
});

test("Settings reads and saves every search.yml and pipeline.yml value a user may change, and refuses what the pipeline would not load", async (t) => {
  const w = workspace();
  const review = await startReviewUi(t, w.env);
  type Full = {
    search: {
      locations: { inside: string[]; remoteOpenTo: string[] };
      freshnessDays: number;
      germanMaxLevel: string;
      earlySelectScore: number | null;
      routeBoardJobs: boolean;
      discoveryBudgetMinutes: number;
      boards: { sites: string[]; keywords: string[]; location: string; postedWithinDays: number };
    };
    pipeline: { caps: Record<string, { views: number | null; searches: number | null; applications: number | null }> };
  };
  const saved = await review.post("/api/settings", {
    search: {
      locations: { inside: ["Berlin", " Hamburg ", "Berlin"], remoteOpenTo: ["EU"] },
      freshnessDays: 14,
      germanMaxLevel: "C1",
      earlySelectScore: 0.9,
      routeBoardJobs: false,
      discoveryBudgetMinutes: 20,
      boards: { sites: ["linkedin", "indeed"], keywords: ["Data Engineer", "Platform Engineer"], location: "Berlin", postedWithinDays: 3 },
    },
    pipeline: { caps: { linkedin: { searches: 8 }, xing: { views: 30 } } },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const after = saved.data as unknown as Full;
  assert.deepEqual(after.search.locations, { inside: ["Berlin", "Hamburg"], remoteOpenTo: ["EU"] });
  assert.equal(after.search.freshnessDays, 14);
  assert.equal(after.search.germanMaxLevel, "C1");
  assert.equal(after.search.earlySelectScore, 0.9);
  assert.equal(after.search.routeBoardJobs, false);
  assert.equal(after.search.discoveryBudgetMinutes, 20);
  assert.deepEqual(after.search.boards, { sites: ["linkedin", "indeed"], keywords: ["Data Engineer", "Platform Engineer"], location: "Berlin", postedWithinDays: 3 });
  assert.equal(after.pipeline.caps["linkedin"]?.searches, 8);
  assert.equal(after.pipeline.caps["xing"]?.views, 30);

  const off = await review.post("/api/settings", { search: { earlySelectScore: null } });
  assert.equal((off.data as unknown as Full).search.earlySelectScore, null, "the running selection can be turned off");

  const searchText = readFileSync(join(w.dir, "search.yml"), "utf8");
  for (const bad of [
    { search: { germanMaxLevel: "D9" } },
    { search: { locations: { inside: [] } } },
    { search: { boards: { sites: ["monster"] } } },
    { search: { boards: { keywords: [] } } },
    { search: { boards: { postedWithinDays: 90 } } },
    { search: { earlySelectScore: 2 } },
    { pipeline: { caps: { monster: { views: 1 } } } },
  ]) assert.equal((await review.post("/api/settings", bad)).status, 400, JSON.stringify(bad));
  assert.equal(readFileSync(join(w.dir, "search.yml"), "utf8"), searchText, "a refused change leaves the file as it was");
});
