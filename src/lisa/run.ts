// How the LISA controller acts on the run: next_job hands out no new job while LISA is
// down or while the parallelism limit is reached. An outage only pauses the run, however
// long it lasts: the controller keeps checking LISA (at most 10 minutes apart), the agent
// harness keeps retrying its model calls (src/hermes/profile.ts), and the run goes on
// when LISA answers; only the run window or the user ends the night.

import type { RunStore } from "../pipeline/store.ts";
import { scaledClock } from "./clock.ts";
import { LISA_POLICY, LisaController } from "./controller.ts";
import { modelEnv } from "../config/model-env.ts";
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
  const run = store.lookup.runningIn("tailoring");
  const jobs = store.jobs.inRun(run.id);
  if (!jobs.some((j) => j.state === "selected")) return null;
  const drafting = jobs.filter((j) => j.state === "drafting");
  if (drafting.some((j) => store.drafts.draft(j.id)?.agent === agent)) return null;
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
 * The controller and proxy the environment configures, or null without
 * AUTOPILOT_MODEL_API (or its older name AUTOPILOT_LISA_API; the server then works without them, as in most tests).
 */
export async function lisaFromEnv(
  env: NodeJS.ProcessEnv,
  store: RunStore,
): Promise<Lisa | null> {
  const api = modelEnv(env, "API");
  if (!api) return null;
  const clock = scaledClock(env["AUTOPILOT_LISA_TIME_SCALE"] ? Number(env["AUTOPILOT_LISA_TIME_SCALE"]) : 1);
  const chains = chainsFromEnv(env);
  if (chains.models.length === 0) throw new Error("AUTOPILOT_MODEL_API is set but no model is named: set AUTOPILOT_MODEL_MODELS (run `otium init model`)");
  const upstream = {
    api: api.replace(/\/+$/, ""),
    key: env["AUTOPILOT_LISA_KEY"] || null,
    models: new ModelChain(chains.models),
    visionModels: new ModelChain(chains.visionModels),
  };
  const controller = new LisaController({
    clock,
    probe: probeLisa(upstream, clock, LISA_POLICY.callTimeoutMs),
    models: () => ({ text: upstream.models.view(), vision: upstream.visionModels.view() }),
  });
  const proxy = new LisaProxy(controller, upstream, (usage) => store.usage.addUsage(usage));
  const [host, port] = splitHostPort(modelEnv(env, "PROXY") ?? "127.0.0.1:4100");
  await proxy.listen(port, host);
  return { controller, proxy };
}

function splitHostPort(value: string): [string, number] {
  const m = /^(.*):(\d+)$/.exec(value);
  if (!m) throw new Error(`AUTOPILOT_MODEL_PROXY is not host:port: ${value}`);
  return [(m[1] as string).replace(/^\[(.*)\]$/, "$1"), Number(m[2])];
}
