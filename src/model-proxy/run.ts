// Builds the model proxy and its controller from the settings. An outage only pauses a run,
// however long it lasts: the controller keeps checking the endpoint (at most 10 minutes apart),
// the agent keeps retrying its model calls (src/hermes/profile.ts), and the run goes on when
// the endpoint answers.

import { scaledClock } from "./clock.ts";
import { MODEL_POLICY, ModelController } from "./controller.ts";
import { modelEnv } from "../config/model-env.ts";
import { chainsFromEnv, ModelChain } from "./models.ts";
import { ModelProxy, probeModel } from "./proxy.ts";

export interface ModelService {
  controller: ModelController;
  proxy: ModelProxy;
}

/**
 * The controller and proxy the environment configures, or null without
 * AUTOPILOT_MODEL_API (or its older name AUTOPILOT_LISA_API; the service then works without them, as in most tests).
 */
export async function modelProxyFromEnv(env: NodeJS.ProcessEnv): Promise<ModelService | null> {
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
  const proxy = new ModelProxy(controller, upstream);
  const [host, port] = splitHostPort(modelEnv(env, "PROXY") ?? "127.0.0.1:4100");
  await proxy.listen(port, host);
  return { controller, proxy };
}

function splitHostPort(value: string): [string, number] {
  const m = /^(.*):(\d+)$/.exec(value);
  if (!m) throw new Error(`AUTOPILOT_MODEL_PROXY is not host:port: ${value}`);
  return [(m[1] as string).replace(/^\[(.*)\]$/, "$1"), Number(m[2])];
}
