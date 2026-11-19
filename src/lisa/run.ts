// How the LISA controller acts on the run: next_job hands out no new job while LISA is
// down or while the parallelism limit is reached, and an outage over 60 minutes stops
// the running run (its summary is written as for any run end), so resume_run on the next start continues it.

import type { RunStore } from "../pipeline/store.ts";
import { scaledClock } from "./clock.ts";
import { LISA_POLICY, LisaController, type LisaSnapshot } from "./controller.ts";
import { chainsFromEnv, ModelChain } from "./models.ts";
import { LisaProxy, probeLisa } from "./proxy.ts";

export interface Lisa {
  controller: LisaController;
  proxy: LisaProxy;
}

export const WAIT_REASONS = ["lisa-down", "parallel-limit", "upstream"] as const;

export interface NextJobWait {
  reason: (typeof WAIT_REASONS)[number];
  detail: string;
  retryAfterSeconds: number;
}

/**
 * Why `agent` must wait before next_job hands it a new job, or null when it may have
 * one. An agent that holds a drafting job always gets it back, and when no selected job
 * is left the answer is null too (next_job then says there is nothing left).
 */
export function nextJobWait(store: RunStore, lisa: LisaController, agent: string): NextJobWait | null {
  const run = store.runningRunIn("tailoring");
  const jobs = store.jobs(run.id);
  if (!jobs.some((j) => j.state === "selected")) return null;
  const drafting = jobs.filter((j) => j.state === "drafting");
  if (drafting.some((j) => store.draft(j.id)?.agent === agent)) return null;
  if (lisa.state === "down") {
    const next = lisa.nextCheckInMs ?? lisa.policy.backoffBaseMs;
    return {
      reason: "lisa-down",
      detail: `LISA is down (${lisa.snapshot().outage?.lastError ?? "no answer"}); the queue is paused until it answers again.`,
      retryAfterSeconds: Math.max(1, Math.ceil(next / 1000)),
    };
  }
  if (drafting.length >= lisa.limit) {
    return {
      reason: "parallel-limit",
      detail: `${drafting.length} jobs are drafting and LISA allows ${lisa.limit} at once now; ask again when one finishes.`,
      retryAfterSeconds: Math.ceil(lisa.policy.parallelWaitMs / 1000),
    };
  }
  return null;
}

/**
 * Stops the running run after an outage over the limit. The run's summary is written by
 * the store's run-end listener (src/review/summary.ts), with the outage in it.
 */
export function stopRunForOutage(store: RunStore, lisa: LisaSnapshot): void {
  const open = store.latestRun();
  if (!open || open.status !== "running") return;
  const minutes = Math.floor((lisa.outage?.forSeconds ?? 0) / 60);
  store.stopRun(`LISA unreachable for ${minutes} minutes (${lisa.outage?.lastError ?? "no answer"}); resume_run continues the run.`);
}

/**
 * The controller and proxy the environment configures, or null without
 * AUTOPILOT_LISA_API (the server then works without them, as in most tests).
 */
export async function lisaFromEnv(
  env: NodeJS.ProcessEnv,
  store: RunStore,
): Promise<Lisa | null> {
  const api = env["AUTOPILOT_LISA_API"];
  if (!api) return null;
  const clock = scaledClock(env["AUTOPILOT_LISA_TIME_SCALE"] ? Number(env["AUTOPILOT_LISA_TIME_SCALE"]) : 1);
  const chains = chainsFromEnv(env);
  const upstream = {
    api: api.replace(/\/+$/, ""),
    key: env["AUTOPILOT_LISA_KEY"] || null,
    models: new ModelChain(chains.models),
    visionModels: new ModelChain(chains.visionModels),
  };
  const controller = new LisaController({
    clock,
    probe: probeLisa(upstream, clock, LISA_POLICY.callTimeoutMs),
    onOutageLimit: (snapshot) => stopRunForOutage(store, snapshot),
    models: () => ({ text: upstream.models.view(), vision: upstream.visionModels.view() }),
  });
  const proxy = new LisaProxy(controller, upstream, (usage) => store.addUsage(usage));
  const [host, port] = splitHostPort(env["AUTOPILOT_LISA_PROXY"] ?? "127.0.0.1:4100");
  await proxy.listen(port, host);
  return { controller, proxy };
}

function splitHostPort(value: string): [string, number] {
  const m = /^(.*):(\d+)$/.exec(value);
  if (!m) throw new Error(`AUTOPILOT_LISA_PROXY is not host:port: ${value}`);
  return [(m[1] as string).replace(/^\[(.*)\]$/, "$1"), Number(m[2])];
}
