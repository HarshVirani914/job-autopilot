// The model chains (#83). Providers rename and retire models without notice, so the
// proxy holds a list of model names for text calls (AUTOPILOT_MODEL_MODELS) and one for
// image calls (AUTOPILOT_MODEL_VISION_MODELS). A call goes to the chain's working model;
// when the endpoint answers that a model does not exist, the chain moves on to the next one and
// keeps it for the rest of the run. The warm-up at each run start tries the chain from
// the first model again.

import { modelEnv } from "../config/model-env.ts";

/** Whether the endpoint's answer says the requested model does not exist (400 or 404 "Model not found"). */
export function isModelNotFound(status: number, text: string): boolean {
  return (status === 400 || status === 404) && /model[^"]{0,80}not found|not found[^"]{0,40}model/i.test(text);
}

export interface ChainView {
  chain: string[];
  /** The model calls go to now, or null when every model in the chain was not found. */
  active: string | null;
  missing: string[];
}

export class ModelChain {
  readonly models: readonly string[];
  #index = 0;

  constructor(models: readonly string[]) {
    this.models = models;
  }

  /** The model to use, or null once every model was not found (or when the chain is empty: no vision model set). */
  get active(): string | null {
    return this.models[this.#index] ?? null;
  }

  /** Moves past `model` after the endpoint said it does not exist; returns the next model or null. */
  notFound(model: string): string | null {
    if (this.models[this.#index] === model) this.#index++;
    return this.active;
  }

  /** Starts again from the first model (the warm-up and the outage checks re-check it). */
  reset(): void {
    this.#index = 0;
  }

  /** Settles on `model` after it answered (the probe tries the chain from the start). */
  use(model: string): void {
    const i = this.models.indexOf(model);
    if (i >= 0) this.#index = i;
  }

  has(model: string): boolean {
    return this.models.includes(model);
  }

  view(): ChainView {
    return { chain: [...this.models], active: this.active, missing: this.models.slice(0, this.#index) };
  }
}

/** A comma list of model names, or null when the variable is unset or empty. */
export function modelList(value: string | undefined): string[] | null {
  const names = (value ?? "").split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  return names.length > 0 ? [...new Set(names)] : null;
}

/**
 * The text and vision chains the environment names: AUTOPILOT_MODEL_MODELS and
 * AUTOPILOT_MODEL_VISION_MODELS, or the single AUTOPILOT_MODEL_MODEL and
 * AUTOPILOT_MODEL_VISION_MODEL (each also under its older AUTOPILOT_LISA_ name). There is no
 * default: a chain nobody named is empty, and the caller says what is missing.
 */
export function chainsFromEnv(env: NodeJS.ProcessEnv): { models: string[]; visionModels: string[] } {
  const one = (name: "MODEL" | "VISION_MODEL"): string[] => {
    const v = modelEnv(env, name);
    return v ? [v] : [];
  };
  return {
    models: modelList(modelEnv(env, "MODELS")) ?? one("MODEL"),
    visionModels: modelList(modelEnv(env, "VISION_MODELS")) ?? one("VISION_MODEL"),
  };
}
