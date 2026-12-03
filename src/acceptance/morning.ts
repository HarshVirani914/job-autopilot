// The acceptance run's morning: after the night this acts as the user through the dashboard's
// core commands (no clicks). It reads what waits, solves the fake CAPTCHA, answers the one
// question no fact covers, approves a held job and hands the jobs back; the script then starts
// the same agent again, and the jobs must reach the outcomes scenario.ts names under
// `morning`. It records its steps for check-morning.ts. Usage: docs/reference.md.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";

import { keysOf, type PipelineRecord } from "./check.ts";
import { readPipeline } from "./core-state.ts";
import { MORNING_POSTINGS, type ScenarioPosting } from "./scenario.ts";
import { errorMessage } from "../util/error.ts";

/** One thing the morning did and whether it went through. */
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

/** What the user asks the agent to do when handing a job back (at most 500 characters). */
const NOTES = {
  "solve-captcha": "I solved the CAPTCHA myself. Open the form again, carry on and submit.",
  answer: "I answered the question you flagged in my answers. Fill it in and submit.",
} as const;

/** Acts as the user for each scenario posting; a failed step is recorded, never thrown. */
export async function actMorning(options: MorningOptions): Promise<MorningStep[]> {
  const fetchIt = options.fetch ?? fetch;
  const review = options.review.replace(/\/+$/, "");
  const site = options.site.replace(/\/+$/, "");
  const steps: MorningStep[] = [];
  const did = (step: string, ok: boolean, detail: string): void => void steps.push({ step, ok, detail });

  const post = async <T>(url: string, body: unknown): Promise<T> => {
    const res = await fetchIt(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${new URL(url).pathname} answered ${res.status}: ${text.slice(0, 200)}`);
    return (text === "" ? {} : JSON.parse(text)) as T;
  };
  const give = <T>(command: string, input: Record<string, unknown> = {}): Promise<T> => post(`${review}/api/core/commands/${command}`, input);

  // What the user opens first.
  let pending: { question: string; jobs: string[] }[] = [];
  try {
    const waiting = await give<{ jobs: unknown[] }>("list_needs_you");
    pending = (await give<{ pending: typeof pending }>("list_answers")).pending;
    did("read what waits for the user", true, `${waiting.jobs.length} job(s) wait`);
  } catch (error) {
    did("read what waits for the user", false, errorMessage(error));
    return steps;
  }

  for (const p of options.postings ?? MORNING_POSTINGS) await actOn(p);
  return steps;

  async function actOn(p: ScenarioPosting): Promise<void> {
    const morning = p.morning;
    if (morning === undefined) return;
    const step = `${p.key}: ${morning.act}`;
    const wanted = morning.act === "approve" ? "queued" : "needs-you";
    const job = options.pipeline.jobs.find((j) => j.state === wanted && keysOf(j).includes(p.key));
    if (job === undefined) {
      if (morning.act !== "approve" && options.pipeline.jobs.some((j) => j.state === "released" && keysOf(j).includes(p.key))) {
        // The agent never reached it (its board stopped for the night), so there was nothing to flag.
        did(step, true, "never flagged: it waits for the next window, so there is nothing to act on");
      } else did(step, false, "the job is not waiting for the user, so there is nothing to act on");
      return;
    }
    try {
      if (morning.act === "approve") {
        await give("approve_job", { job_id: job.jobId });
        did(step, true, "approved");
        return;
      }
      if (morning.act === "solve-captcha") {
        const [flow = "", id = ""] = p.key.split(":");
        await post(`${site}/__mock/captcha-solved?flow=${encodeURIComponent(flow)}&job=${encodeURIComponent(id)}`, {});
      } else {
        const question = pending.find((q) => q.jobs.includes(job.jobId))?.question;
        if (question === undefined || morning.answer === undefined) throw new Error("the job lists no question to answer");
        await give("save_answer", { question, answer: morning.answer });
      }
      await give("hand_back_job", { job_id: job.jobId, reason: NOTES[morning.act] });
      did(step, true, "handed back");
    } catch (error) {
      did(step, false, errorMessage(error));
    }
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { review: { type: "string" }, site: { type: "string" }, data: { type: "string" }, out: { type: "string" } } });
  const out = values.out ?? "runs/acceptance/morning.json";
  const steps = await actMorning({
    review: values.review ?? "http://127.0.0.1:6091",
    site: values.site ?? process.env["MOCK_SITE_URL"] ?? "http://127.0.0.1:4319",
    pipeline: readPipeline(values.data ?? process.env["AUTOPILOT_DATA"] ?? "runs/acceptance/data"),
  });
  for (const s of steps) console.log(`${s.ok ? "ok  " : "FAIL"}  ${s.step}  ${s.detail}`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify({ steps }, null, 2)}\n`);
  process.exit(steps.every((s) => s.ok) ? 0 : 1);
}
