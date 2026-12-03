// The stages agents work, in one list: a new one is a file beside this and a line here.

import { route } from "./route.ts";
import { apply } from "./apply.ts";
import type { AgentStage } from "./stage.ts";
import { tailor } from "./tailor.ts";

// The order is the order of work in a job: stages are generic over what they read of the user's data.
export const AGENT_STAGES: readonly AgentStage<any>[] = [route, tailor, apply];

/** The first stage that takes a job in this state and wants it, if any. */
export const stageFor = (state: string, wanted: (stage: AgentStage) => boolean): AgentStage | undefined => AGENT_STAGES.find((s) => (s.takes as readonly string[]).includes(state) && wanted(s));

/** The stage of a task's kind; throws for a kind no stage has. */
export function stageOf(kind: string): AgentStage {
  const stage = AGENT_STAGES.find((s) => s.kind === kind);
  if (!stage) throw new Error(`no stage works a task of kind ${kind}`);
  return stage;
}
