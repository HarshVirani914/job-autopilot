// Preflight check: a model endpoint and at least one model are named. It does not call the
// endpoint: a model that is unreachable pauses a running run, it does not refuse one.

import { modelEnv, modelNames } from "../../config/model-env.ts";
import type { Check } from "./check.ts";

export const model: Check = {
  name: "model",
  required: true,
  fix: "Set model.api and model.models in the dashboard (Settings) or with `otium init model`.",
  run({ env }) {
    const missing = [...(modelEnv(env, "API") ? [] : ["model.api"]), ...(modelNames(env, "MODELS").length > 0 ? [] : ["model.models"])];
    if (missing.length > 0) throw new Error(`Not set: ${missing.join(", ")}`);
  },
};
