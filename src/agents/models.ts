// Model and reasoning effort choices per agent. Each agent offers its own documented values; a model
// can also be typed (a full id, an Ollama name). The choice goes on the night's command line as flags,
// so the agent's own defaults stay as the user set them. Hermes is not here: its model comes from the
// endpoint's list (init model) and its effort is mapped by the model proxy.

export type ModelAgent = "claude" | "codex";

export interface ModelOptions {
  /** Documented aliases offered first; any other value is typed. */
  models: string[];
  efforts: string[];
}

/** The values offered per agent; Codex has no model aliases, so its model is always typed. */
export const MODEL_OPTIONS: Record<ModelAgent, ModelOptions> = {
  claude: { models: ["opus", "sonnet", "haiku", "fable", "best", "opusplan"], efforts: ["low", "medium", "high", "xhigh", "max"] },
  codex: { models: [], efforts: ["minimal", "low", "medium", "high", "xhigh"] },
};

/** Whether this agent kind takes a model and effort choice (Hermes does not). */
export function hasModelChoice(kind: string): kind is ModelAgent {
  return kind === "claude" || kind === "codex";
}

/** A model name an agent's CLI could take: letters, digits and . _ : / - [ ] (the `[1m]` suffix), no spaces. */
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/\-[\]]*$/;

/** Empty means the agent's own default. Returns the problem, or null. */
export function modelProblem(kind: ModelAgent, model: string, effort: string): string | null {
  if (model !== "" && !MODEL.test(model)) return `"${model}" is not a model name (letters, digits and . _ : / - [ ] only).`;
  if (effort !== "" && !MODEL_OPTIONS[kind].efforts.includes(effort)) return `effort for ${kind} is one of ${MODEL_OPTIONS[kind].efforts.join(", ")}.`;
  return null;
}
