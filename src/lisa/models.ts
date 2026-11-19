// The LISA model chains (#83). LISA renames and retires models without notice, so the
// proxy holds a list of model names for text calls (AUTOPILOT_LISA_MODELS) and one for
// image calls (AUTOPILOT_LISA_VISION_MODELS). A call goes to the chain's working model;
// when LISA answers that a model does not exist, the chain moves on to the next one and
// keeps it for the rest of the run. The warm-up at each run start tries the chain from
// the first model again.

export const DEFAULT_MODELS = ["lisa-pro", "lisa-flash"] as const;
export const DEFAULT_VISION_MODELS = ["lisa-vision"] as const;

/** Whether LISA's answer says the requested model does not exist (400 or 404 "Model not found"). */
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
    if (models.length === 0) throw new Error("a model chain needs at least one model");
    this.models = models;
  }

  /** The model to use, or null once every model was not found. */
  get active(): string | null {
    return this.models[this.#index] ?? null;
  }

  /** Moves past `model` after LISA said it does not exist; returns the next model or null. */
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
 * The text and vision chains the environment names. Without AUTOPILOT_LISA_MODELS the
 * text chain is AUTOPILOT_LISA_MODEL (default lisa-pro) followed by lisa-flash; without
 * AUTOPILOT_LISA_VISION_MODELS the vision chain is AUTOPILOT_LISA_VISION_MODEL (default
 * lisa-vision).
 */
export function chainsFromEnv(env: NodeJS.ProcessEnv): { models: string[]; visionModels: string[] } {
  const single = env["AUTOPILOT_LISA_MODEL"] || DEFAULT_MODELS[0];
  const models = modelList(env["AUTOPILOT_LISA_MODELS"]) ?? [...new Set([single, ...DEFAULT_MODELS.slice(1)])];
  const visionModels = modelList(env["AUTOPILOT_LISA_VISION_MODELS"]) ?? [env["AUTOPILOT_LISA_VISION_MODEL"] || DEFAULT_VISION_MODELS[0]];
  return { models, visionModels };
}
