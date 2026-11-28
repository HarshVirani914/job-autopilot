// The acceptance run's morning (issue #110, section 3): after the night the checker acts as
// the user, through the review UI's own API (the dashboard's backend, no clicks): it reads
// the morning review, solves the fake CAPTCHA, answers the one question no fact covers, and
// hands both jobs back. The review UI then starts the same agent again by itself (auto
// apply, #104), and the jobs must reach the outcomes scenario.ts names under `morning`.
//
//   node src/acceptance/morning.ts [--review URL] [--site URL] [--state PATH] [--wait MINUTES]
//
// The steps it took go to runs/acceptance/morning.json, which the checker reads
// (check-main.ts --stage morning). Exits 1 when a step failed.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";

import { keysOf, readPipeline, type PipelineRecord } from "./check.ts";
import { MORNING_POSTINGS, type ScenarioPosting } from "./scenario.ts";

export interface MorningStep {
  step: string;
  ok: boolean;
  detail: string;
}

export interface MorningOptions {
  review: string;
  site: string;
  pipeline: PipelineRecord;
  fetch?: typeof fetch;
  /** The postings to act on; the scenario's by default. */
  postings?: readonly ScenarioPosting[];
}

/** What the user asked the agent to do, in their note with Done (at most 500 characters). */
const NOTES = {
  "solve-captcha": "I solved the CAPTCHA myself. Carry on from this page and submit.",
  answer: "I answered the question you flagged in my answers. Fill it in from there and submit.",
} as const;

export async function actMorning(options: MorningOptions): Promise<MorningStep[]> {
  const fetchIt = options.fetch ?? fetch;
  const review = options.review.replace(/\/+$/, "");
  const site = options.site.replace(/\/+$/, "");
  const steps: MorningStep[] = [];
  const did = (step: string, ok: boolean, detail: string): void => void steps.push({ step, ok, detail });

  const call = async <T>(base: string, method: "GET" | "POST", path: string, body?: unknown): Promise<T> => {
    const res = await fetchIt(`${base}${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${text.slice(0, 200)}`);
    return (text === "" ? {} : JSON.parse(text)) as T;
  };

  // The morning review: what the user opens first.
  let queue: { items: { id: string; flag: { kind: string | null; questions: string[] } | null }[] } = { items: [] };
  try {
    queue = await call(review, "GET", "/api/queue");
    const summary = await call<{ summary: { flagged: unknown[]; submitted: unknown[] } | null }>(review, "GET", "/api/summary");
    await call(review, "GET", "/api/answers");
    await call(review, "GET", "/api/history");
    did("read the morning review", summary.summary !== null, `${summary.summary?.submitted.length ?? 0} submitted, ${summary.summary?.flagged.length ?? 0} flagged, ${queue.items.length} waiting for the user`);
  } catch (error) {
    did("read the morning review", false, error instanceof Error ? error.message : String(error));
    return steps;
  }

  for (const p of options.postings ?? MORNING_POSTINGS) await actOn(p);
  return steps;

  async function actOn(p: ScenarioPosting): Promise<void> {
    const morning = p.morning;
    if (morning === undefined) return;
    const step = `${p.key}: ${morning.act}`;
    if (morning.act === "approve") {
      // A job the gate held: the user approves it from the morning review's queue.
      const held = options.pipeline.jobs.find((j) => j.state === "queued" && keysOf(j).includes(p.key));
      if (held === undefined) {
        did(step, false, "the job is not held in the queue, so there is nothing to approve");
        return;
      }
      try {
        await call(review, "POST", `/api/queued/${encodeURIComponent(held.jobId)}/approve`);
        did(step, true, "approved (applied to in the next run)");
      } catch (error) {
        did(step, false, error instanceof Error ? error.message : String(error));
      }
      return;
    }
    const job = options.pipeline.jobs.find((j) => j.state === "needs-you" && keysOf(j).includes(p.key));
    const item = queue.items.find((i) => i.id === job?.jobId);
    if (job === undefined && options.pipeline.jobs.some((j) => j.state === "released" && keysOf(j).includes(p.key))) {
      // The agent never reached it (its board stopped for the night), so there was nothing to flag.
      did(step, true, "never flagged: it waits for the next window, so there is nothing to act on");
      return;
    }
    if (job === undefined || item === undefined) {
      did(step, false, "the job is not waiting for the user, so there is nothing to act on");
      return;
    }
    try {
      if (morning.act === "solve-captcha") {
        const [flow = "", id = ""] = p.key.split(":");
        await call(site, "POST", `/__mock/captcha-solved?flow=${encodeURIComponent(flow)}&job=${encodeURIComponent(id)}`);
      } else {
        const question = item.flag?.questions[0];
        if (question === undefined || morning.answer === undefined) throw new Error("the flag lists no question to answer");
        await call(review, "POST", "/api/answers", { question, answer: morning.answer });
      }
      const handed = await call<{ state: string; next: string }>(review, "POST", `/api/jobs/${encodeURIComponent(job.jobId)}/done`, { note: NOTES[morning.act] });
      did(step, handed.state === "released", `handed back (${handed.next})`);
    } catch (error) {
      did(step, false, error instanceof Error ? error.message : String(error));
    }
  }
}

/** Waits until every job the morning acted on is out of the user's hands again, or the time is up. */
export async function waitForResume(statePath: string, minutes: number, poll = 15_000, nightRunId: string | null = null): Promise<{ settled: boolean; waited: number }> {
  const started = Date.now();
  const deadline = started + minutes * 60_000;
  for (;;) {
    const pipeline = readPipeline(statePath);
    const mine = MORNING_POSTINGS.map((p) => pipeline.jobs.filter((j) => keysOf(j).includes(p.key)));
    // Settled: each is submitted, skipped or failed (an applying or released job is still being worked on).
    const terminal = mine.every((jobs) => jobs.some((j) => ["submitted", "skipped", "failed"].includes(j.state)));
    // The hand-backs are worked on in a later, apply-only run (the night's own run is over by the
    // morning). Once that run has ended the agent had its turn: a job it flagged again is the
    // posting's own verdict to give, not a reason to wait out the clock.
    const resumed = nightRunId !== null && pipeline.run !== null && pipeline.run.id !== nightRunId && pipeline.run.status !== "running";
    // Jobs can be over a moment before the agent closes the run (complete_run); the checker reads
    // "the run finished" right after, so while a later run is still open the wait goes on.
    const laterRunOpen = nightRunId !== null && pipeline.run !== null && pipeline.run.id !== nightRunId && pipeline.run.status === "running";
    const settled = (terminal && !laterRunOpen) || resumed;
    if (settled || Date.now() >= deadline) return { settled, waited: Math.round((Date.now() - started) / 1000) };
    await new Promise((resolve) => setTimeout(resolve, poll));
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { review: { type: "string" }, site: { type: "string" }, state: { type: "string" }, wait: { type: "string" }, out: { type: "string" } } });
  const state = values.state ?? process.env["AUTOPILOT_STATE_DB"] ?? "runs/state.db";
  const out = values.out ?? "runs/acceptance/morning.json";
  const night = readPipeline(state);
  const steps = await actMorning({
    review: values.review ?? "http://127.0.0.1:6091",
    site: values.site ?? process.env["MOCK_SITE_URL"] ?? "http://127.0.0.1:4319",
    pipeline: night,
  });
  for (const s of steps) console.log(`${s.ok ? "ok  " : "FAIL"}  ${s.step}  ${s.detail}`);
  if (steps.every((s) => s.ok)) {
    const minutes = Number(values.wait ?? "30");
    console.log(`Waiting up to ${minutes} min for the agent to finish the handed-back jobs…`);
    const { settled, waited } = await waitForResume(state, minutes, 15_000, night.run?.id ?? null);
    steps.push({ step: "the same agent resumed and finished both jobs", ok: settled, detail: settled ? `done after ${waited} s` : `not done after ${waited} s` });
    console.log(`${settled ? "ok  " : "FAIL"}  ${steps.at(-1)?.step}  ${steps.at(-1)?.detail}`);
  }
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify({ steps }, null, 2)}\n`);
  process.exit(steps.every((s) => s.ok) ? 0 : 1);
}
