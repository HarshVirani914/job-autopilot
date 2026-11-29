// `otium init`: the guided setup. It walks through every step a new user needs,
// in order, and can be run again at any time: each step shows what is set and offers to
// keep it. `otium init <step>` runs one step. Every answer is saved as soon as its
// step ends, so a cancelled run keeps what was done. The steps are in init/, one file each.
//
// Secrets (the model key, the mailbox password, the vault key, the portal password) go to
// the macOS Keychain or the vault, never to a file and never to the screen.

import { refresh, type Context } from "./context.ts";
import type { Prompter } from "./prompter.ts";
import { stepAgents } from "./init/agents.ts";
import { CV_TOOLS, runCvTools } from "./init/cv-tools.ts";
import { stepCv } from "./init/cv.ts";
import { stepData } from "./init/data.ts";
import { stepFinish } from "./init/finish.ts";
import { stepMail } from "./init/mail.ts";
import { stepModel } from "./init/model.ts";
import { stepNights } from "./init/nights.ts";
import { stepPasswords } from "./init/passwords.ts";
import { stepSearch } from "./init/search.ts";
import { saveEnv, type Wizard } from "./init/shared.ts";
import { STEPS, TITLES, type StepId } from "./init/titles.ts";
import { stepTools } from "./init/tools.ts";
import { stepYou } from "./init/you.ts";

export { CV_TOOLS, STEPS };
export type { StepId };

/** Runs one step, or all of them in order; each step saves on finish, so a cancelled prompt keeps earlier steps. Returns the refreshed context. */
export async function runInit(ctx: Context, p: Prompter, processEnv: Record<string, string | undefined>, only?: StepId | typeof CV_TOOLS): Promise<Context> {
  const w: Wizard = { ctx, p, processEnv };
  if (only === CV_TOOLS) return runCvTools(w);
  p.intro(only ? `otium setup: ${TITLES[only].toLowerCase()}` : "otium setup");
  if (!only) {
    p.note(
      [
        "This sets up everything a night needs, in about ten minutes:",
        "tools, your data, your mailbox, the model and your portal password.",
        "",
        "Run it again at any time: each step shows what is set and offers to keep it.",
        "Secrets go to the macOS Keychain, never to a file.",
        "Nothing is applied for until you start a run, and the first one is a dry run.",
      ].join("\n"),
      "Welcome",
    );
  }
  for (const id of only ? [only] : STEPS) {
    p.step(TITLES[id]);
    await STEP[id](w);
    w.ctx = refresh(w.ctx, processEnv);
  }
  return w.ctx;
}

const STEP: Record<StepId, (w: Wizard) => Promise<void>> = {
  tools: stepTools,
  agents: (w) => stepAgents({ ...w, save: (v) => saveEnv(w, v) }),
  data: stepData,
  you: stepYou,
  cv: stepCv,
  search: stepSearch,
  mail: stepMail,
  model: stepModel,
  passwords: stepPasswords,
  nights: stepNights,
  finish: stepFinish,
};

/** The step named by `value`, or undefined when it names none. */
export function stepId(value: string | undefined): StepId | typeof CV_TOOLS | undefined {
  if (!value) return undefined;
  if (value === CV_TOOLS) return CV_TOOLS;
  if ((STEPS as readonly string[]).includes(value)) return value as StepId;
  throw new Error(`No setup step "${value}". Steps: ${STEPS.join(", ")}, or ${CV_TOOLS}.`);
}
