// The stages agents work, in one list: a new one is a file beside this and a line here.

import type { AgentStage } from "./stage.ts";
import { tailor } from "./tailor.ts";

export const AGENT_STAGES: readonly AgentStage[] = [tailor];

/** The stage whose work a job in this state waits for, if any. */
export const stageFor = (state: string): AgentStage | undefined => AGENT_STAGES.find((s) => (s.takes as readonly string[]).includes(state));

/** The stage of a task's kind; throws for a kind no stage has. */
export function stageOf(kind: string): AgentStage {
  const stage = AGENT_STAGES.find((s) => s.kind === kind);
  if (!stage) throw new Error(`no stage works a task of kind ${kind}`);
  return stage;
}
