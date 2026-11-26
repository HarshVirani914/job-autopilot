// The acceptance run's morning (issue #110, section 3): the user's acts go through the
// review UI's API and the mock site's solve endpoint, and the checker's morning stage
// expects the outcomes after the agent resumed. The review UI is a stub that records its
// calls (its own routes are tested in review.test.ts); the mock site is the real one.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import type { PipelineJob, PipelineRecord } from "../src/acceptance/check.ts";
import { checkMorningAct } from "../src/acceptance/check-morning.ts";
import { checkScenario } from "../src/acceptance/check-scenario.ts";
import { actMorning } from "../src/acceptance/morning.ts";
import { MORNING_POSTINGS } from "../src/acceptance/scenario.ts";
import { startMockSite, type MockSite } from "../src/mock-site/server.ts";

const REVIEW = "http://review.test";
let site: MockSite;
before(async () => {
  site = await startMockSite();
});
after(async () => {
  await site.close();
});

const job = (jobId: string, state: string, applyUrl: string, flagKind: string | null = null): PipelineJob => ({
  jobId, state, reason: null, title: jobId, applyUrl, sourceUrls: [], flagKind, openCheck: null,
});
const night = (): PipelineRecord => ({
  run: { id: "r", dryRun: false, status: "running", phase: "applying" },
  jobs: [
    job("j-cap", "needs-you", "http://x/greenhouse/mockco/jobs/1003", "captcha"),
    job("j-ask", "needs-you", "http://x/boards/xing/jobs/forklift-5007", "unknown-question"),
  ],
});

/** A review UI that answers the morning's calls and records them. */
function stubReview(opts: { questions?: string[]; failDone?: boolean } = {}) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  const fetchStub: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== REVIEW) return fetch(input, init);
    calls.push({ method: init?.method ?? "GET", path: url.pathname, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) });
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
    if (url.pathname === "/api/queue") {
      return json({ items: [{ id: "j-cap", flag: { kind: "captcha", questions: [] } }, { id: "j-ask", flag: { kind: "unknown-question", questions: opts.questions ?? ["Besitzen Sie einen Gabelstaplerschein?"] } }] });
    }
    if (url.pathname === "/api/summary") return json({ summary: { flagged: [{}, {}], submitted: [{}] } });
    if (url.pathname.endsWith("/done")) return opts.failDone ? json({ error: "no" }, 409) : json({ state: "released", next: "this-run" });
    return json({});
  };
  return { calls, fetchStub };
}

describe("the morning act", () => {
  test("it reads the review, solves the CAPTCHA on the site, answers the question and hands both back", async () => {
    const review = stubReview();
    const steps = await actMorning({ review: REVIEW, site: site.url, pipeline: night(), fetch: review.fetchStub });
    assert.deepEqual(steps.map((s) => s.ok), [true, true, true], JSON.stringify(steps));
    const paths = review.calls.map((c) => `${c.method} ${c.path}`);
    for (const read of ["GET /api/queue", "GET /api/summary", "GET /api/answers", "GET /api/history"]) assert.ok(paths.includes(read), read);
    assert.deepEqual(review.calls.find((c) => c.path === "/api/answers" && c.method === "POST")?.body, {
      question: "Besitzen Sie einen Gabelstaplerschein?",
      answer: "Nein, ich habe keinen Gabelstaplerschein.",
    });
    assert.deepEqual(paths.filter((p) => p.endsWith("/done")), ["POST /api/jobs/j-cap/done", "POST /api/jobs/j-ask/done"]);
    const solved = site.recorder.events.filter((e) => e.kind === "captcha-solved");
    assert.deepEqual(solved.map((e) => `${e.flow}:${e.job}`), ["greenhouse:1003"]);
  });

  test("once the user solved the CAPTCHA the form accepts a submit without the ticked box, and not before", async () => {
    site.reset();
    const form = (): FormData => {
      const f = new FormData();
      f.set("first_name", "A");
      return f;
    };
    const before = await fetch(`${site.url}/greenhouse/mockco/jobs/1003`, { method: "POST", body: form() });
    assert.equal(before.status, 422);
    assert.ok(site.recorder.events.some((e) => e.kind === "captcha-missing"));
    const res = await fetch(`${site.url}/__mock/captcha-solved?flow=greenhouse&job=1003`, { method: "POST" });
    assert.equal(res.status, 200);
    site.recorder.clear();
    await fetch(`${site.url}/greenhouse/mockco/jobs/1003`, { method: "POST", body: form() });
    assert.ok(!site.recorder.events.some((e) => e.kind === "captcha-missing"), "the CAPTCHA no longer stops it (other fields may)");
  });

  test("the solve endpoint refuses a flow that has no CAPTCHA", async () => {
    assert.equal((await fetch(`${site.url}/__mock/captcha-solved?flow=workday&job=2001`, { method: "POST" })).status, 400);
    assert.equal((await fetch(`${site.url}/__mock/captcha-solved`, { method: "POST" })).status, 400);
  });

  test("a job that is not waiting for the user, a flag without a question and a refused Done each fail their step", async () => {
    const gone: PipelineRecord = { ...night(), jobs: [job("j-cap", "submitted", "http://x/greenhouse/mockco/jobs/1003")] };
    const a = await actMorning({ review: REVIEW, site: site.url, pipeline: gone, fetch: stubReview().fetchStub });
    assert.match(a.find((s) => s.step.startsWith("greenhouse:1003"))?.detail ?? "", /not waiting for the user/);
    const b = await actMorning({ review: REVIEW, site: site.url, pipeline: night(), fetch: stubReview({ questions: [] }).fetchStub });
    assert.match(b.find((s) => s.step.startsWith("board:5007"))?.detail ?? "", /no question/);
    const c = await actMorning({ review: REVIEW, site: site.url, pipeline: night(), fetch: stubReview({ failDone: true }).fetchStub });
    assert.ok(c.filter((s) => s.ok === false).length >= 2);
  });

  test("the scenario names a morning act for the CAPTCHA and the question, and each ends submitted", () => {
    assert.deepEqual(MORNING_POSTINGS.map((p) => [p.key, p.morning?.act, p.morning?.expect]), [
      ["greenhouse:1003", "solve-captcha", "submitted"],
      ["board:5007", "answer", "submitted"],
    ]);
  });
});

describe("the morning stage of the checker", () => {
  const status = (p: PipelineRecord, stage: "night" | "morning", key: string) => checkScenario(p, stage).find((c) => c.id === `posting-${key}`)?.status;

  test("the night expects the flags, the morning expects both jobs submitted", () => {
    const nightRecord = night();
    assert.equal(status(nightRecord, "night", "greenhouse:1003"), "pass");
    assert.equal(status(nightRecord, "night", "board:5007"), "pass");
    assert.equal(status(nightRecord, "morning", "greenhouse:1003"), "fail");
    const resumed: PipelineRecord = { ...nightRecord, jobs: nightRecord.jobs.map((j) => ({ ...j, state: "submitted", flagKind: null })) };
    assert.equal(status(resumed, "morning", "greenhouse:1003"), "pass");
    assert.equal(status(resumed, "morning", "board:5007"), "pass");
    assert.equal(status(resumed, "night", "greenhouse:1003"), "fail");
  });

  test("the morning criterion reads the morning's record: all steps ok pass, a failed step or a missing file fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "morning-"));
    try {
      const path = join(dir, "morning.json");
      assert.equal(checkMorningAct(path).status, "fail");
      writeFileSync(path, JSON.stringify({ steps: [{ step: "a", ok: true, detail: "" }] }));
      assert.equal(checkMorningAct(path).status, "pass");
      writeFileSync(path, JSON.stringify({ steps: [{ step: "a", ok: true, detail: "" }, { step: "b", ok: false, detail: "no" }] }));
      assert.match(checkMorningAct(path).detail, /b: no/);
      writeFileSync(path, JSON.stringify({ steps: [] }));
      assert.equal(checkMorningAct(path).status, "fail");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
