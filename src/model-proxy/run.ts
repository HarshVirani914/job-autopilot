// How the model controller acts on the run: next_job hands out no new job while the model endpoint is
// down or while the parallelism limit is reached. An outage only pauses the run, however
// long it lasts: the controller keeps checking the model endpoint (at most 10 minutes apart), the agent
// harness keeps retrying its model calls (src/hermes/profile.ts), and the run goes on
// when the model endpoint answers; only the run window or the user ends the night.

import type { RunStore } from "../pipeline/store.ts";
import { scaledClock } from "./clock.ts";
import { MODEL_POLICY, ModelController } from "./controller.ts";
import { modelEnv } from "../config/model-env.ts";
import { chainsFromEnv, ModelChain } from "./models.ts";
import { ModelProxy, probeModel } from "./proxy.ts";

export interface ModelService {
  controller: ModelController;
  proxy: ModelProxy;
}

export const WAIT_REASONS = ["model-down", "parallel-limit", "upstream"] as const;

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
export function nextJobWait(store: RunStore, controller: ModelController, agent: string): NextJobWait | null {
  const run = store.lookup.runningIn("tailoring");
  const jobs = store.jobs.inRun(run.id);
  if (!jobs.some((j) => j.state === "selected")) return null;
  const drafting = jobs.filter((j) => j.state === "drafting");
  if (drafting.some((j) => store.drafts.draft(j.id)?.agent === agent)) return null;
  if (controller.state === "down") {
    const next = controller.nextCheckInMs ?? controller.policy.backoffBaseMs;
    return {
      reason: "model-down",
      detail: `The model endpoint is down (${controller.snapshot().outage?.lastError ?? "no answer"}); the queue is paused until it answers again.`,
      retryAfterSeconds: Math.max(1, Math.ceil(next / 1000)),
    };
  }
  if (drafting.length >= controller.limit) {
    return {
      reason: "parallel-limit",
      detail: `${drafting.length} jobs are drafting and the model endpoint allows ${controller.limit} at once now; ask again when one finishes.`,
      retryAfterSeconds: Math.ceil(controller.policy.parallelWaitMs / 1000),
    };
  }
  return null;
}

/**
 * The controller and proxy the environment configures, or null without
 * AUTOPILOT_MODEL_API (or its older name AUTOPILOT_LISA_API; the server then works without them, as in most tests).
 */
export async function modelProxyFromEnv(
  env: NodeJS.ProcessEnv,
  store: RunStore,
): Promise<ModelService | null> {
  const api = modelEnv(env, "API");
  if (!api) return null;
  const clock = scaledClock(Number(modelEnv(env, "TIME_SCALE") ?? 1));
  const chains = chainsFromEnv(env);
  if (chains.models.length === 0) throw new Error("AUTOPILOT_MODEL_API is set but no model is named: set AUTOPILOT_MODEL_MODELS (run `otium init model`)");
  const upstream = {
    api: api.replace(/\/+$/, ""),
    key: modelEnv(env, "KEY") ?? null,
    models: new ModelChain(chains.models),
    visionModels: new ModelChain(chains.visionModels),
  };
  const controller = new ModelController({
    clock,
    probe: probeModel(upstream, clock, MODEL_POLICY.callTimeoutMs),
    models: () => ({ text: upstream.models.view(), vision: upstream.visionModels.view() }),
  });
  const proxy = new ModelProxy(controller, upstream, (usage) => store.usage.addUsage(usage));
  const [host, port] = splitHostPort(modelEnv(env, "PROXY") ?? "127.0.0.1:4100");
  await proxy.listen(port, host);
  return { controller, proxy };
}

function splitHostPort(value: string): [string, number] {
  const m = /^(.*):(\d+)$/.exec(value);
  if (!m) throw new Error(`AUTOPILOT_MODEL_PROXY is not host:port: ${value}`);
  return [(m[1] as string).replace(/^\[(.*)\]$/, "$1"), Number(m[2])];
}
