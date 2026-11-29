// The model endpoint settings. The names are neutral (AUTOPILOT_MODEL_API, ...); the earlier
// AUTOPILOT_LISA_* names, from when the author's university model was the only endpoint,
// are still read when the new one is not set. Nothing here has a built-in endpoint or model
// name: the user chooses them (`otium init model`).

export type ModelSetting = "API" | "PROXY" | "MODELS" | "VISION_MODELS" | "MODEL" | "VISION_MODEL" | "TIME_SCALE" | "KEY";

/** The value of one model setting, from AUTOPILOT_MODEL_<name> or else AUTOPILOT_LISA_<name>; undefined when neither is set. */
export function modelEnv(env: Readonly<Record<string, string | undefined>>, name: ModelSetting): string | undefined {
  return env[`AUTOPILOT_MODEL_${name}`] || env[`AUTOPILOT_LISA_${name}`] || undefined;
}

/** A comma list setting as names; empty when unset. */
export function modelNames(env: Readonly<Record<string, string | undefined>>, name: "MODELS" | "VISION_MODELS"): string[] {
  return (modelEnv(env, name) ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}
