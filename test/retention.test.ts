// Issue #29: retention cleanup, through the pipeline server's tools. A run of the mock
// application site's Greenhouse jobs is drafted and applied to as in the applying tests;
// run_retention (and the server's own sweeps at submission and at start_run) must delete
// step screenshots, staged uploads, agent logs, failed drafts and unselected scraped jobs
// when due, and never the sent CV and letter or an unmatched confirmation screenshot.
//
// Files the tools do not create (the browser's step screenshots, the agent harness's logs)
// are put on disk by the test, as the harness would; their age is set with utimes against
// the server's fixed clock (AUTOPILOT_NOW, moved with restartAt).

import assert from "node:assert/strict";
import { existsSync, lutimesSync, mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { startMockSite, type MockSite } from "../src/mock-site/server.ts";
import { applyingRun, PNG, submitForm, tempDir, type Handed } from "./applying-kit.ts";
import { DiscoveryKit, idIn, NOW } from "./discovery-kit.ts";
import { PipelineHarness } from "./harness.ts";

const DAY = 86_400_000;
const at = (days: number): string => new Date(Date.parse(NOW) + days * DAY).toISOString();
/** Sets a file's modification time to `days` after the test clock's start. */
const age = (path: string, days: number): void => utimesSync(path, new Date(at(days)), new Date(at(days)));

const kit = new DiscoveryKit();
let site: MockSite;

before(async () => {
  await kit.before();
  site = await startMockSite({ now: () => new Date(NOW) });
});
after(async () => {
  await site.close();
  await kit.after();
});
afterEach(async () => {
  site.reset();
  await kit.afterEach();
});

interface Deleted {
  kind: string;
  path: string;
}
interface Retention {
  days: number;
  deleted: Deleted[];
  counts: Record<string, number>;
}

const sweep = async (): Promise<Retention> => (await kit.ok("run_retention")) as unknown as Retention;

interface Run {
  resumes: string;
  proof: string;
  staging: string;
  logs: string;
  runId: string;
  jobId: string;
  /** The application folder of the submitted job, absolute. */
  folder: string;
  /** Flag screenshots of the jobs left needs-you, by job id. */
  flagged: Map<string, string>;
  /** The step screenshot the browser left in the submitted job's proof folder. */
  step: string;
  /** The staged uploads of the submitted job, before it was submitted. */
  staged: string;
  unselected: string[];
}

/**
 * Job 1001 is applied to and submitted; of the other jobs one is flagged with a screenshot
 * and the rest are closed postings the open check skips. A
 * step screenshot sits in 1001's proof folder when it is submitted. `failedDrafts` more
 * jobs are selected and fail drafting.
 */
async function applied(t: TestContext, opts: { jobs?: number; failedDrafts?: number } = {}): Promise<Run> {
  const logs = join(tempDir(t, "autopilot-logs-"), "logs");
  const { browser, resumes, proof, staging } = await applyingRun(t, kit, {
    env: { AUTOPILOT_GREENHOUSE_BOARDS: `${site.url}/greenhouse`, AUTOPILOT_LOGS: logs },
    discover: () => kit.discover("mockco"),
    jobs: 4,
    ...opts,
  });
  const status = await kit.ok("get_status");
  const runId = (status["run"] as { id: string }).id;
  const jobs = status["jobs"] as { id: string; state: string; reason: string | null; title: string | null }[];
  const jobId = idIn("greenhouse", "1001");
  const flagged = new Map<string, string>();
  let step = "";
  let staged = "";
  let folder = "";
  for (;;) {
    const handed = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed;
    if (!handed.job) break;
    if (handed.job.id !== jobId) {
      await kit.ok("flag_job", { agent: "browser", job_id: handed.job.id, kind: "captcha", detail: "a CAPTCHA", screenshot: PNG });
      continue;
    }
    folder = join(resumes, "applications", handed.job.folder ?? "");
    staged = join(staging, jobId);
    assert.ok(existsSync(staged), "the uploads were staged for the job");
    mkdirSync(join(proof, runId, jobId), { recursive: true });
    step = join(proof, runId, jobId, "step-1.png");
    writeFileSync(step, Buffer.from(PNG, "base64"));
    await kit.ok("resolve_questions", {
      agent: "browser",
      job_id: jobId,
      questions: [
        { question: "Are you legally authorized to work in Germany?", required: true },
        { question: "What is your notice period or earliest start date?", required: true },
      ],
    });
    await kit.ok("ready_to_submit", { agent: "browser", job_id: jobId });
    const final = await submitForm(handed);
    await browser.show(final.url, final.page);
    await kit.ok("record_submission", { agent: "browser", job_id: jobId });
  }
  for (const j of jobs) {
    const flag = ((await kit.ok("get_application", { job_id: j.id }))["application"] as { flag: { screenshot: string | null } | null } | null)?.flag;
    if (flag?.screenshot) flagged.set(j.id, flag.screenshot);
  }
  return {
    resumes,
    proof,
    staging,
    logs,
    runId,
    jobId,
    folder,
    flagged,
    step,
    staged,
    unselected: jobs.filter((j) => j.state === "skipped" && j.reason?.startsWith("selection:")).map((j) => j.id),
  };
}

const pdfs = (folder: string): string[] => readdirSync(folder).filter((f) => /\.(pdf|html)$/.test(f));

describe("when an application finishes", () => {
  test("its step screenshots and staged uploads are deleted at once; the confirmation proof, the sent CV and the letter stay", async (t) => {
    const run = await applied(t);
    assert.equal(run.flagged.size, 1, "the flagged job waits for the user with its flag screenshot");

    assert.equal(existsSync(run.step), false, "the step screenshot of the submitted job is gone");
    assert.equal(existsSync(run.staged), false, "its staged uploads are gone");
    const proof = join(run.proof, run.runId, run.jobId);
    assert.deepEqual(readdirSync(proof).sort(), ["confirmation.html", "final.png"]);
    assert.ok(pdfs(run.folder).some((f) => /cv/i.test(f) && f.endsWith(".pdf")), "the sent CV is kept");
    assert.ok(pdfs(run.folder).some((f) => /cover/i.test(f)), "the cover letter is kept");
    // Jobs that still need the user keep their screenshots.
    for (const file of run.flagged.values()) assert.ok(existsSync(file), "a flagged job's screenshot stays while it needs the user");
  });
});

describe("run_retention", () => {
  test("deletes flag screenshots only once 15 days old, and the flag no longer points at them", async (t) => {
    const run = await applied(t);
    for (const file of run.flagged.values()) age(file, 0);

    await kit.restartAt(at(14));
    assert.deepEqual((await sweep()).deleted, []);
    for (const file of run.flagged.values()) assert.ok(existsSync(file));

    await kit.restartAt(at(16));
    const swept = await sweep();
    assert.equal(swept.days, 15);
    assert.deepEqual(swept.deleted.map((d) => d.path).sort(), [...run.flagged.values()].sort());
    assert.equal(swept.counts["step-artefact"], run.flagged.size);
    for (const [jobId, file] of run.flagged) {
      assert.equal(existsSync(file), false);
      const app = (await kit.ok("get_application", { job_id: jobId }))["application"] as { flag: { screenshot: string | null } };
      assert.equal(app.flag.screenshot, null);
    }
    assert.deepEqual((await sweep()).deleted, [], "a second sweep finds nothing");
  });

  test("never deletes an unmatched confirmation screenshot or page, nor the sent CV and letter, however old", async (t) => {
    const run = await applied(t);
    const proof = join(run.proof, run.runId, run.jobId);
    for (const name of readdirSync(proof)) age(join(proof, name), 0);
    const documents = pdfs(run.folder);
    await kit.restartAt(at(400));
    const swept = await sweep();
    assert.deepEqual(readdirSync(proof).sort(), ["confirmation.html", "final.png"]);
    assert.deepEqual(pdfs(run.folder), documents);
    assert.deepEqual(
      swept.deleted.filter((d) => d.path.startsWith(proof) || d.path.startsWith(run.folder)),
      [],
    );
    const app = (await kit.ok("get_application", { job_id: run.jobId }))["application"] as { submission: { screenshot: string | null } };
    assert.equal(app.submission.screenshot, join(proof, "final.png"), "the submission still points at its screenshot");
  });

  test("deletes agent logs older than 15 days and empties their folders, never following a link out of the folder", async (t) => {
    const run = await applied(t);
    const outside = tempDir(t, "autopilot-outside-");
    const precious = join(outside, "precious.txt");
    writeFileSync(precious, "not an artefact");
    age(precious, -100);
    mkdirSync(join(run.logs, "night-1"), { recursive: true });
    const old = join(run.logs, "night-1", "agent.log");
    const young = join(run.logs, "agent-today.log");
    writeFileSync(old, "log");
    writeFileSync(young, "log");
    symlinkSync(outside, join(run.logs, "escape"));
    age(old, -16);
    age(young, -14);
    lutimesSync(join(run.logs, "escape"), new Date(at(-16)), new Date(at(-16)));

    const swept = await sweep();
    assert.deepEqual(swept.deleted.map((d) => d.path).sort(), [old, join(run.logs, "escape")].sort());
    assert.equal(existsSync(old), false);
    assert.equal(existsSync(join(run.logs, "night-1")), false, "the emptied folder goes too");
    assert.ok(existsSync(young));
    assert.ok(existsSync(precious), "what the link pointed at is untouched");
  });

  test("deletes failed drafts and unselected scraped jobs after 15 days, keeping drafted and submitted applications", async (t) => {
    const run = await applied(t, { jobs: 2, failedDrafts: 1 });
    assert.ok(run.unselected.length > 0, "jobs below the batch were not selected");
    const titled = async (): Promise<Map<string, string | null>> =>
      new Map(((await kit.ok("get_status"))["jobs"] as { id: string; title: string | null }[]).map((j) => [j.id, j.title]));
    const applicationsFolder = (): string[] => readdirSync(join(run.resumes, "applications")).filter((f) => !/^tracker\./i.test(f));
    const before = applicationsFolder();
    assert.equal(before.length, 3, "two drafted applications and the failed draft");

    await kit.restartAt(at(14));
    assert.deepEqual((await sweep()).deleted, []);
    assert.equal(applicationsFolder().length, 3);

    await kit.restartAt(at(16));
    const swept = await sweep();
    assert.equal(swept.counts["failed-draft"], 1);
    assert.equal(swept.counts["unselected-job"], run.unselected.length);
    assert.deepEqual(swept.deleted.filter((d) => d.kind === "unselected-job").map((d) => d.path).sort(), [...run.unselected].sort());
    assert.equal(applicationsFolder().length, 2);
    assert.ok(existsSync(run.folder), "the submitted application's folder is kept");
    const titles = await titled();
    for (const id of run.unselected) assert.equal(titles.get(id), null, "the scraped posting is gone");
    assert.notEqual(titles.get(run.jobId), null, "a selected job keeps its posting");
  });

  test("works outside the run window, where other tools are refused", async (t) => {
    const logs = join(tempDir(t, "autopilot-logs-"), "logs");
    mkdirSync(logs);
    const old = join(logs, "agent.log");
    writeFileSync(old, "log");
    // Monday noon UTC is outside the default 22:00 to 07:00 window in Germany.
    const noon = "2026-11-16T12:00:00.000Z";
    utimesSync(old, new Date("2026-10-01T00:00:00.000Z"), new Date("2026-10-01T00:00:00.000Z"));
    const h = new PipelineHarness({ AUTOPILOT_NOW: noon, AUTOPILOT_PIPELINE: join(logs, "none.yml"), AUTOPILOT_LOGS: logs });
    t.after(() => h.dispose());
    await h.start();
    const started = await h.call("start_run");
    assert.equal(started.isError, true);
    assert.match(started.text, /Outside the run window/);
    const res = await h.call("run_retention");
    assert.equal(res.isError, false, res.text);
    assert.deepEqual((res.data["deleted"] as Deleted[]).map((d) => d.path), [old]);
  });
});

describe("start_run", () => {
  test("sweeps what is due before the night's work begins", async (t) => {
    const run = await applied(t);
    for (const file of run.flagged.values()) age(file, 0);
    await kit.ok("complete_phase", { phase: "applying" });
    await kit.ok("complete_phase", { phase: "reporting" });
    await kit.restartAt(at(16));
    await kit.ok("start_run");
    for (const file of run.flagged.values()) assert.equal(existsSync(file), false);
  });
});
