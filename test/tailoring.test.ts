// Issue #13: the tailoring tools. Agents take selected jobs, write job_posting.md with the
// intake answers defaulted, run the Resumes/cv commands (fakes with the real command line,
// in test/fixtures/resumes), record fit rows and provisional proposals, and finish drafts.

import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { parse } from "yaml";

import { DiscoveryKit, idIn } from "./discovery-kit.ts";
import { PipelineHarness, type ToolResult } from "./harness.ts";

const FIXTURE = new URL("./fixtures/resumes/", import.meta.url).pathname;
const NODE_MODULES = new URL("../node_modules", import.meta.url).pathname;

const kit = new DiscoveryKit();
before(() => kit.before());
after(() => kit.after());
afterEach(() => kit.afterEach());

interface HandedJob {
  id: string;
  title: string;
  company: string;
  description: string;
  folder: string;
  sendDate: string;
  startDate: string;
}

/** A copy of the test Resumes repository, removed after the test. */
function resumesCopy(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-resumes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(FIXTURE, dir, { recursive: true });
  // The fake cv scripts read YAML with this repository's yaml package.
  symlinkSync(NODE_MODULES, join(dir, "node_modules"));
  return dir;
}

/** Starts a run and brings it to phase tailoring with the top `limit` acme jobs selected. */
async function tailoring(t: TestContext, opts: { limit?: number; env?: Record<string, string> } = {}): Promise<string> {
  const resumes = resumesCopy(t);
  await kit.startServer({ AUTOPILOT_RESUMES: resumes, ...opts.env });
  await kit.startInDiscovery();
  await kit.discover("acme");
  await kit.ok("complete_phase", { phase: "discovery" });
  await kit.ok("select_jobs", { limit: opts.limit ?? 3 });
  await kit.ok("complete_phase", { phase: "selection" });
  return resumes;
}

async function nextJob(agent: string, h: PipelineHarness = kit.h): Promise<{ job: HandedJob | null; resumed: boolean }> {
  const res = await h.call("next_job", { agent });
  assert.equal(res.isError, false, res.text);
  return res.data as unknown as { job: HandedJob | null; resumed: boolean };
}

async function mustNextJob(agent: string): Promise<HandedJob> {
  const { job } = await nextJob(agent);
  assert.ok(job, "a job was handed out");
  return job;
}

function frontMatter(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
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
    ...overrides,
  };
}

async function recordPosting(agent: string, jobId: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return kit.ok("record_job_posting", { agent, job_id: jobId, front_matter: frontMatter(), ...args });
}

async function cv(agent: string, jobId: string, command: string): Promise<CvView> {
  const res = await kit.h.call("run_cv", { agent, job_id: jobId, command });
  assert.equal(res.isError, false, res.text);
  return res.data as unknown as CvView;
}

interface CvView {
  command: string;
  exitCode: number;
  ok: boolean;
  stdout: string;
  stderr: string;
  files: { path: string; bytes: number; written: boolean }[];
  truth: { ok: boolean; errors: string[]; notes: string[]; provisional: { id: string; critical: boolean }[] } | null;
}

async function recordFit(agent: string, jobId: string): Promise<Record<string, unknown>> {
  return kit.ok("record_fit", {
    agent,
    job_id: jobId,
    judgements: [{ must: "Works well in a team", status: "have", evidence: "stories/techstaunch.yml#what_i_did" }],
    verdict: "apply",
    reason: "Python and team work covered; Kubernetes is the one gap.",
  });
}

/** Runs every step a drafted job needs. */
async function draftFully(agent: string, jobId: string, overrides: Record<string, unknown> = {}): Promise<void> {
  await recordPosting(agent, jobId, { front_matter: frontMatter(overrides) });
  assert.equal((await cv(agent, jobId, "fit")).ok, true);
  await recordFit(agent, jobId);
  for (const command of ["select", "check-truth", "build", "ats-check"]) {
    const r = await cv(agent, jobId, command);
    assert.equal(r.ok, true, `${command}: ${r.stderr}`);
  }
}

function refused(res: ToolResult, pattern: RegExp): void {
  assert.equal(res.isError, true, `expected a refusal, got ${res.text}`);
  assert.match(res.text, pattern);
}

async function jobState(id: string): Promise<{ state: string; reason: string | null }> {
  const job = (await kit.jobs()).get(id);
  assert.ok(job, `job ${id} is in the run`);
  return { state: job.state, reason: job.reason };
}

describe("next_job", () => {
  test("hands each selected job to exactly one agent, also across two server processes", async (t) => {
    const resumes = await tailoring(t, { limit: 3 });
    const second = new PipelineHarness({ ...kit.h.env }, { dbPath: kit.h.dbPath });
    t.after(() => second.dispose());
    await second.start();

    const handed = await Promise.all([
      nextJob("agent-1"),
      nextJob("agent-2", second),
      nextJob("agent-3"),
      nextJob("agent-4", second),
    ]);
    const ids = handed.map((h) => h.job?.id).filter((id) => id !== undefined);
    assert.equal(ids.length, 3, "three selected jobs, one agent left without");
    assert.equal(new Set(ids).size, 3, "no job handed out twice");
    assert.equal(handed.filter((h) => h.job === null).length, 1);

    const folders = handed.flatMap((h) => (h.job ? [h.job.folder] : []));
    assert.equal(new Set(folders).size, 3);
    for (const folder of folders) assert.ok(existsSync(join(resumes, folder)), `${folder} was created`);

    const states = await kit.jobs();
    for (const id of ids) assert.equal(states.get(id)?.state, "drafting");
    assert.equal((await nextJob("agent-5")).job, null);
  });

  test("an agent that already holds a job gets it back, after a restart too", async (t) => {
    await tailoring(t);
    const first = await mustNextJob("agent-1");
    await kit.h.restart();
    const again = await nextJob("agent-1");
    assert.equal(again.resumed, true);
    assert.equal(again.job?.id, first.id);
    assert.equal(again.job?.folder, first.folder);
  });

  test("hands out the best score first, with the posting text, folder and intake dates", async (t) => {
    await tailoring(t, { limit: 5 });
    const status = await kit.jobs();
    const best = [...status.values()]
      .filter((j) => j.state === "selected")
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.id.localeCompare(b.id))[0];
    const job = await mustNextJob("agent-1");
    assert.equal(job.id, best?.id);
    assert.ok(job.description.length > 0);
    // Sunday 15 November, 21:00 in Germany: the night of the 15th; start 14 days later.
    assert.equal(job.sendDate, "2026-11-15");
    assert.equal(job.startDate, "2026-11-29");
  });

  test("names the folder {Company}_{Role} without legal form or gender marker", async (t) => {
    await tailoring(t, { limit: 5 });
    const folders = new Map<string, string>();
    for (let i = 0; i < 5; i++) {
      const job = await mustNextJob(`agent-${i}`);
      folders.set(job.id, job.folder);
    }
    // "Werkstudent Machine Learning (m/w/d)" at Acme Robotics.
    assert.equal(folders.get(idIn("greenhouse", "7001001")), "applications/AcmeRobotics_WerkstudentMachineLearning");
    for (const folder of folders.values()) assert.ok(folder.split("/")[1]!.length < 40, folder);
  });

  test("works from phase discovery on: before tailoring it asks the agent to wait while no job is selected", async (t) => {
    await kit.startServer({ AUTOPILOT_RESUMES: resumesCopy(t) });
    await kit.ok("start_run");
    refused(await kit.h.call("next_job", { agent: "agent-1" }), /phase warm-up; this tool works in phase tailoring, or earlier from phase discovery on/);
    await kit.ok("complete_phase", { phase: "warm-up" });
    const data = await kit.ok("next_job", { agent: "agent-1" });
    assert.equal(data["job"], null);
    assert.deepEqual(data["wait"], {
      reason: "upstream",
      detail: "No selected job is waiting; the run is still in phase discovery, so more jobs may be selected. Ask again later.",
      retryAfterSeconds: 60,
    });
    await kit.finishRun();
    await kit.ok("start_run");
    for (const phase of ["warm-up", "discovery", "selection", "tailoring"]) await kit.ok("complete_phase", { phase });
    refused(await kit.h.call("next_job", { agent: "agent-1" }), /phase applying; this tool works in phase tailoring/);
  });
});

describe("record_job_posting", () => {
  test("writes job_posting.md with the posting's front matter, the intake defaults and the posting text", async (t) => {
    const resumes = await tailoring(t);
    const job = await mustNextJob("agent-1");
    const data = await recordPosting("agent-1", job.id, {
      front_matter: frontMatter({
        posting_language: "de",
        role_type: "internship",
        internship_kind: "mandatory",
        contact: { name: "Anna Müller", last_name: "Müller", gender: "f" },
      }),
    });
    assert.deepEqual(data["intake"], {
      cvLang: "de",
      coverLetter: true,
      sendDate: "2026-11-15",
      startDate: "2026-11-29",
      contact: { name: "Anna Müller", last_name: "Müller", gender: "f" },
    });
    assert.equal(data["path"], `${job.folder}/job_posting.md`);

    const text = readFileSync(join(resumes, job.folder, "job_posting.md"), "utf8");
    const m = /^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/.exec(text);
    assert.ok(m, "front matter, then the posting text");
    const fm = parse(m[1]!) as Record<string, unknown>;
    assert.equal(fm["company"], job.company);
    assert.equal(fm["role"], job.title);
    assert.match(String(fm["url"]), /^https?:\/\//);
    assert.equal(fm["cv_lang"], "de");
    assert.equal(fm["cover_letter"], true);
    assert.equal(fm["send_date"], "2026-11-15");
    assert.equal(fm["start_date"], "2026-11-29");
    assert.equal(fm["posting_language"], "de");
    assert.deepEqual([fm["role_type"], fm["internship_kind"]], ["internship", "mandatory"]);
    assert.deepEqual(fm["must_haves"], ["Python experience", "Works well in a team", "Kubernetes in production"]);
    assert.equal(m[2]!.trim(), job.description.trim());
  });

  test("no contact means a generic greeting; a form without a letter field means no letter", async (t) => {
    await tailoring(t);
    const job = await mustNextJob("agent-1");
    const data = await recordPosting("agent-1", job.id, { cover_letter: false });
    const intake = data["intake"] as Record<string, unknown>;
    assert.equal(intake["contact"], null);
    assert.equal(intake["coverLetter"], false);
    assert.equal(intake["cvLang"], "en");
  });

  test("sent on or after the 21st, the start date is the 1st of the next month", async (t) => {
    // Saturday 21 November 2026, 22:00 in Germany.
    await tailoring(t, { env: { AUTOPILOT_NOW: "2026-11-21T21:00:00.000Z" } });
    const job = await mustNextJob("agent-1");
    assert.equal(job.sendDate, "2026-11-21");
    assert.equal(job.startDate, "2026-12-01");
  });

  test("a run started after midnight sends on the night before", async (t) => {
    // Monday 16 November 2026, 01:30 in Germany: still the night of the 15th.
    await tailoring(t, { env: { AUTOPILOT_NOW: "2026-11-16T00:30:00.000Z" } });
    const job = await mustNextJob("agent-1");
    assert.equal(job.sendDate, "2026-11-15");
    assert.equal(job.startDate, "2026-11-29");
  });

  test("only the agent the job was handed to can write it", async (t) => {
    await tailoring(t);
    const job = await mustNextJob("agent-1");
    const res = await kit.h.call("record_job_posting", { agent: "agent-2", job_id: job.id, front_matter: frontMatter() });
    refused(res, /held by agent agent-1, not agent-2/);
  });
});

describe("run_cv", () => {
  test("refuses before the job posting is recorded", async (t) => {
    await tailoring(t);
    const job = await mustNextJob("agent-1");
    refused(await kit.h.call("run_cv", { agent: "agent-1", job_id: job.id, command: "fit" }), /record_job_posting/);
  });

  test("runs each command as a black box and returns its exit code, output and files", async (t) => {
    await tailoring(t);
    const job = await mustNextJob("agent-1");
    await recordPosting("agent-1", job.id);

    const fit = await cv("agent-1", job.id, "fit");
    assert.equal(fit.exitCode, 0);
    assert.match(fit.stdout, /Proposed verdict: FIX FIRST/);
    assert.deepEqual(
      fit.files.map((f) => [f.path, f.written]),
      [
        [`${job.folder}/fit.md`, true],
        [`${job.folder}/job_posting.md`, false],
      ],
    );
    assert.equal(fit.truth, null);

    const select = await cv("agent-1", job.id, "select");
    assert.deepEqual(
      select.files.filter((f) => f.written).map((f) => f.path),
      [`${job.folder}/cover-letter.content.yml`, `${job.folder}/cv.content.yml`, `${job.folder}/decisions.md`],
    );

    const truth = await cv("agent-1", job.id, "check-truth");
    assert.deepEqual(truth.truth, { ok: true, errors: [], notes: [], provisional: [] });

    const build = await cv("agent-1", job.id, "build");
    assert.deepEqual(
      build.files.filter((f) => f.written).map((f) => f.path),
      [`${job.folder}/cover-letter.html`, `${job.folder}/cover-letter.pdf`, `${job.folder}/cv.pdf`],
    );
    assert.equal((await cv("agent-1", job.id, "ats-check")).ok, true);
  });

  test("a failing command is a result with its exit code, not a tool error", async (t) => {
    await tailoring(t, { env: { FAKE_CV_FAIL: "check-truth,build" } });
    const job = await mustNextJob("agent-1");
    await recordPosting("agent-1", job.id);
    await cv("agent-1", job.id, "select");

    const truth = await cv("agent-1", job.id, "check-truth");
    assert.equal(truth.exitCode, 1);
    assert.equal(truth.ok, false);
    assert.deepEqual(truth.truth?.errors, ['cv.content.yml: number "99" not found in stories/ or the profile']);

    const build = await cv("agent-1", job.id, "build");
    assert.equal(build.exitCode, 1);
    assert.match(build.stderr, /fake build failure/);
    assert.deepEqual(build.files.filter((f) => f.written), []);
  });
});

describe("build_application", () => {
  test("runs select, check-truth, build and ats-check in one call, with output only on failure", async (t) => {
    await tailoring(t);
    const job = await mustNextJob("agent-1");
    refused(await kit.h.call("build_application", { agent: "agent-1", job_id: job.id }), /record_job_posting/);
    await recordPosting("agent-1", job.id);
    await cv("agent-1", job.id, "fit");

    const res = await kit.ok("build_application", { agent: "agent-1", job_id: job.id });
    assert.equal(res["ok"], true);
    assert.equal(res["failed"], null);
    const steps = res["steps"] as { command: string; ok: boolean; output: string }[];
    assert.deepEqual(steps.map((s) => [s.command, s.ok, s.output]), [
      ["select", true, ""],
      ["check-truth", true, ""],
      ["build", true, ""],
      ["ats-check", true, ""],
    ]);
    assert.deepEqual(res["truth"], { ok: true, errors: [], notes: [], provisional: [] });
    for (const file of ["cv.content.yml", "cv.pdf", "cover-letter.pdf"]) {
      assert.ok((res["written"] as string[]).includes(`${job.folder}/${file}`), file);
    }
  });

  test("stops at the first failing command and returns its output and check-truth's errors", async (t) => {
    await tailoring(t, { env: { FAKE_CV_FAIL: "check-truth,build" } });
    const job = await mustNextJob("agent-1");
    await recordPosting("agent-1", job.id);

    const res = await kit.ok("build_application", { agent: "agent-1", job_id: job.id });
    assert.equal(res["ok"], false);
    assert.equal(res["failed"], "check-truth");
    const steps = res["steps"] as { command: string; ok: boolean; output: string }[];
    assert.deepEqual(steps.map((s) => [s.command, s.ok]), [
      ["select", true],
      ["check-truth", false],
    ]);
    assert.notEqual(steps[1]?.output, "");
    assert.deepEqual((res["truth"] as { errors: string[] }).errors, ['cv.content.yml: number "99" not found in stories/ or the profile']);
  });
});

describe("record_fit", () => {
  test("needs a passing fit run and a judgement for every needs-judgement row", async (t) => {
    await tailoring(t);
    const job = await mustNextJob("agent-1");
    await recordPosting("agent-1", job.id);
    const args = { agent: "agent-1", job_id: job.id, verdict: "apply", reason: "fits" };
    refused(await kit.h.call("record_fit", args), /Run fit/);

    await cv("agent-1", job.id, "fit");
    refused(await kit.h.call("record_fit", args), /Judge every "needs judgement" row first: "Works well in a team"/);
    refused(
      await kit.h.call("record_fit", { ...args, judgements: [{ must: "Teamwork", status: "have" }] }),
      /Not a must-have row of fit.md: "Teamwork"/,
    );
    refused(
      await kit.h.call("record_fit", {
        ...args,
        verdict: "fix-first",
        judgements: [{ must: "Works well in a team", status: "have" }],
      }),
      /fix_first/,
    );
  });

  test("records every must-have's final status and writes the agent sections, which fit keeps", async (t) => {
    const resumes = await tailoring(t);
    const job = await mustNextJob("agent-1");
    await recordPosting("agent-1", job.id);
    await cv("agent-1", job.id, "fit");
    const fit = await recordFit("agent-1", job.id);
    assert.deepEqual(fit, {
      verdict: "apply",
      reason: "Python and team work covered; Kubernetes is the one gap.",
      fixFirst: null,
      proposedVerdict: "fix first",
      mustHaves: [
        { must: "Python experience", status: "have", by: "script", evidence: "stories/techstaunch.yml" },
        { must: "Works well in a team", status: "have", by: "agent", evidence: "stories/techstaunch.yml#what_i_did" },
        { must: "Kubernetes in production", status: "missing", by: "script", evidence: null },
      ],
      missing: ["Kubernetes in production"],
    });

    await cv("agent-1", job.id, "fit");
    const text = readFileSync(join(resumes, job.folder, "fit.md"), "utf8");
    assert.match(text, /- Works well in a team: have — stories\/techstaunch.yml#what_i_did/);
    assert.match(text, /- Verdict: apply\n- Reason \(one line\): Python and team work covered/);
  });
});

describe("propose_provisional", () => {
  async function propose(jobId: string, item: Record<string, unknown>, critical?: boolean): Promise<ToolResult> {
    return kit.h.call("propose_provisional", {
      agent: "agent-1",
      job_id: jobId,
      item: { kind: "bullet", story: "techstaunch", sources: ["stories/techstaunch.yml#what_i_did"], ...item },
      ...(critical === undefined ? {} : { critical }),
    });
  }

  async function classOf(jobId: string, item: Record<string, unknown>, critical?: boolean): Promise<[boolean, string[]]> {
    const res = await propose(jobId, item, critical);
    assert.equal(res.isError, false, res.text);
    return [res.data["critical"] as boolean, res.data["reasons"] as string[]];
  }

  test("classes new numbers, new skills, company claims, letter openings and German text as critical", async (t) => {
    await tailoring(t);
    const job = await mustNextJob("agent-1");
    const id = job.id;

    // Numbers (40, 3) and skills (Python, FastAPI) the approved library already says.
    assert.deepEqual(await classOf(id, { id: "p-known", en: "Shipped Python and FastAPI services for 3 teams, 40% faster." }), [false, []]);
    assert.deepEqual(await classOf(id, { id: "p-number", en: "Cut Python build time by 25%." }), [true, ["new number: 25"]]);
    assert.deepEqual(await classOf(id, { id: "p-skill", en: "Packaged the Python services with Docker." }), [
      true,
      ["new skill or tool: docker"],
    ]);
    assert.deepEqual(await classOf(id, { id: "p-name", en: "Built Python services like the ones Acme runs." }), [
      true,
      ["company claim: names Acme Robotics"],
    ]);
    assert.deepEqual(
      await classOf(id, { id: "p-opening", kind: "letter-company", story: undefined, place: "opening", basis: "jd", en: "Your robots need reliable software." }),
      [true, ["company claim: a company line of the letter", "letter opening"]],
    );
    assert.deepEqual(await classOf(id, { id: "p-german", de: "Baute Python-Dienste für 3 Teams." }), [true, ["German text"]]);
    assert.deepEqual(await classOf(id, { id: "p-held", en: "Built Python services." }, true), [true, ["held by the agent"]]);
  });

  test("a bullet's story given as a source path is stored as the card's name; an unknown card is refused (#107)", async (t) => {
    const resumes = await tailoring(t);
    const job = await mustNextJob("agent-1");
    const res = await propose(job.id, { id: "p-path", story: "stories/techstaunch.yml#what_i_did", en: "Shipped Python services." });
    assert.equal(res.isError, false, res.text);
    const items = (parse(readFileSync(join(resumes, "library", "provisional.yml"), "utf8")) as { items: { id: string; story: string }[] }).items;
    assert.equal(items.find((i) => i.id === "p-path")?.story, "techstaunch", "Resumes promotes it into bullets/techstaunch.yml");
    const unknown = await propose(job.id, { id: "p-nope", story: "no-such-story", en: "Did things." });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /no story card no-such-story.*story is one of: .*techstaunch/);
  });

  test("writes the item to provisional.yml for this application only, keeping the file's comments", async (t) => {
    const resumes = await tailoring(t);
    const job = await mustNextJob("agent-1");
    const res = await propose(job.id, { id: "p-known", angles: ["ai-engineering"], en: "Shipped Python services for 3 teams." });
    assert.equal(res.isError, false, res.text);
    const app = job.folder.split("/")[1];
    assert.equal(res.data["forApp"], app);
    assert.equal(res.data["file"], "library/provisional.yml");

    const text = readFileSync(join(resumes, "library", "provisional.yml"), "utf8");
    assert.match(text, /^# Provisional library items/);
    assert.deepEqual((parse(text) as { items: unknown[] }).items, [
      {
        id: "p-known",
        kind: "bullet",
        story: "techstaunch",
        for_app: app,
        angles: ["ai-engineering"],
        en: "Shipped Python services for 3 teams.",
        sources: ["stories/techstaunch.yml#what_i_did"],
        critical: false,
        proposed: "2026-11-15",
      },
    ]);

    // select picks it up and check-truth reports it with its class.
    await recordPosting("agent-1", job.id);
    await cv("agent-1", job.id, "select");
    assert.deepEqual((await cv("agent-1", job.id, "check-truth")).truth?.provisional, [{ id: "p-known", critical: false }]);
  });

  test("refuses a taken id, a bullet without its story and an item without sources", async (t) => {
    await tailoring(t);
    const job = await mustNextJob("agent-1");
    refused(await propose(job.id, { id: "techstaunch-api", en: "Built services." }), /id techstaunch-api is taken/);
    refused(await propose(job.id, { id: "p-1", story: undefined, en: "Built services." }), /needs story/);
    refused(await propose(job.id, { id: "p-2", en: "Built services.", sources: [] }), /sources/);
    refused(await propose(job.id, { id: "p-3", kind: "letter-company", story: undefined, en: "Hi." }), /place/);
  });
});

describe("finish_draft", () => {
  test("moves a job whose commands all passed, in order, to drafted", async (t) => {
    await tailoring(t);
    const job = await mustNextJob("agent-1");
    refused(
      await kit.h.call("finish_draft", { agent: "agent-1", job_id: job.id, outcome: "drafted" }),
      /not drafted yet: the job posting is not recorded; the fit rows and verdict are not recorded; fit has not run/,
    );
    await draftFully("agent-1", job.id);

    // select after check-truth and build makes them stale.
    await cv("agent-1", job.id, "select");
    refused(
      await kit.h.call("finish_draft", { agent: "agent-1", job_id: job.id, outcome: "drafted" }),
      /check-truth has not run since the last select; build has not run since the last select/,
    );
    for (const command of ["check-truth", "build", "ats-check"]) await cv("agent-1", job.id, command);

    const done = await kit.ok("finish_draft", { agent: "agent-1", job_id: job.id, outcome: "drafted" });
    assert.deepEqual(done["job"], { id: job.id, state: "drafted", reason: null });
    assert.deepEqual(await jobState(job.id), { state: "drafted", reason: null });

    // The draft is closed: no more commands on it, and the agent gets a new job.
    refused(await kit.h.call("run_cv", { agent: "agent-1", job_id: job.id, command: "fit" }), /is drafted, no longer drafting/);
    const next = await nextJob("agent-1");
    assert.notEqual(next.job?.id, job.id);
    assert.equal(next.resumed, false);
  });

  test("a posting that does not state its work mode drafts like any other (#81)", async (t) => {
    // The user is suitable for any work mode: work_mode unknown neither fails nor flags a job.
    await tailoring(t);
    const job = await mustNextJob("agent-1");
    await draftFully("agent-1", job.id, { work_mode: "unknown" });
    const draft = (await kit.ok("get_draft", { job_id: job.id }))["draft"] as Record<string, unknown>;
    assert.equal((draft["frontMatter"] as Record<string, unknown>)["work_mode"], "unknown");
    const done = await kit.ok("finish_draft", { agent: "agent-1", job_id: job.id, outcome: "drafted" });
    assert.deepEqual(done["job"], { id: job.id, state: "drafted", reason: null });
  });

  test("refuses drafted while a command's latest run failed", async (t) => {
    await tailoring(t, { env: { FAKE_CV_FAIL: "ats-check" } });
    const job = await mustNextJob("agent-1");
    await recordPosting("agent-1", job.id);
    await cv("agent-1", job.id, "fit");
    await recordFit("agent-1", job.id);
    for (const command of ["select", "check-truth", "build", "ats-check"]) await cv("agent-1", job.id, command);
    refused(
      await kit.h.call("finish_draft", { agent: "agent-1", job_id: job.id, outcome: "drafted" }),
      /ats-check failed \(exit 1\)/,
    );
  });

  test("moves a job to failed with the reason", async (t) => {
    await tailoring(t);
    const job = await mustNextJob("agent-1");
    refused(await kit.h.call("finish_draft", { agent: "agent-1", job_id: job.id, outcome: "failed" }), /needs a reason/);
    await kit.ok("finish_draft", {
      agent: "agent-1",
      job_id: job.id,
      outcome: "failed",
      reason: "ats-check: the letter runs to two pages",
    });
    assert.deepEqual(await jobState(job.id), { state: "failed", reason: "ats-check: the letter runs to two pages" });
  });
});

describe("get_draft", () => {
  test("shows what tailoring recorded for a job", async (t) => {
    await tailoring(t);
    const job = await mustNextJob("agent-1");
    await draftFully("agent-1", job.id);
    const res = await kit.h.call("propose_provisional", {
      agent: "agent-1",
      job_id: job.id,
      item: { id: "p-de", kind: "bullet", story: "techstaunch", de: "Baute Dienste.", sources: ["stories/techstaunch.yml"] },
    });
    assert.equal(res.isError, false, res.text);

    const draft = (await kit.ok("get_draft", { job_id: job.id }))["draft"] as Record<string, unknown>;
    assert.equal(draft["agent"], "agent-1");
    assert.equal(`applications/${String(draft["app"])}`, job.folder);
    assert.equal((draft["intake"] as Record<string, unknown>)["startDate"], "2026-11-29");
    assert.equal((draft["fit"] as Record<string, unknown>)["verdict"], "apply");
    assert.deepEqual(
      (draft["commands"] as { command: string; exitCode: number }[]).map((c) => [c.command, c.exitCode]),
      [["fit", 0], ["select", 0], ["check-truth", 0], ["build", 0], ["ats-check", 0]],
    );
    assert.deepEqual(
      (draft["proposals"] as { id: string; critical: boolean; reasons: string[] }[]).map((p) => [p.id, p.critical, p.reasons]),
      [["p-de", true, ["German text"]]],
    );
    assert.equal((await kit.ok("get_draft", { job_id: "job-unknown" }))["draft"], null);
  });
});
