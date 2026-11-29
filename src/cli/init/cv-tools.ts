// `otium init cv-tools`: the short setup for the by-hand CV tools only (data, profile, CV
// and skills), with no Hermes, browser, vault or model.

import { installCvSkills, SKILLS_HOMES, skillsFolder, type SkillsHome } from "../../agents/cv-skills.ts";
import { type Context, refresh } from "../context.ts";
import { type Wizard, shown } from "./shared.ts";
import { TITLES } from "./titles.ts";
import { stepTools } from "./tools.ts";
import { stepData } from "./data.ts";
import { stepYou } from "./you.ts";
import { stepCv } from "./cv.ts";

/** `otium init cv-tools`: only what the by-hand CV tools need, no Hermes, browser, vault or model. */
export const CV_TOOLS = "cv-tools";

/** Runs only the steps the by-hand CV tools need. */
export async function runCvTools(w: Wizard): Promise<Context> {
  const { p, processEnv } = w;
  p.intro("otium setup: CV tools only");
  p.note(
    [
      "This sets up the CV tools for working by hand: your data folder, your details and facts,",
      "Chromium and poppler for the PDFs, and skills for your own agent. No Hermes, browser,",
      "vault or model is needed. Run `otium init` later to add the overnight autopilot.",
    ].join("\n"),
    "Welcome",
  );
  const steps: [string, (w: Wizard) => Promise<void>][] = [
    [TITLES.tools, (x) => stepTools(x, CV_TOOLS_PROGRAMS)],
    [TITLES.data, stepData],
    [TITLES.you, stepYou],
    [TITLES.cv, stepCv],
    ["Skills for your agent", stepCvSkills],
  ];
  for (const [title, step] of steps) {
    p.step(title);
    await step(w);
    w.ctx = refresh(w.ctx, processEnv);
  }
  const cmd = w.ctx.system.which("otium") ? "otium" : "./otium";
  p.note(
    [
      `${cmd} cv fit|select|check-truth|build|ats-check applications/{Company}_{Role}`,
      `${cmd} tracker list`,
      "Or open your agent and say: \"Apply to this job: <link or text>\" (the otium-apply skill).",
    ].join("\n"),
    "Next",
  );
  p.outro("CV tools ready.");
  return w.ctx;
}

const CV_TOOLS_PROGRAMS = ["chromium", "poppler"];
/** Copies the by-hand skills into the skills folders of the agents the user picks. */
export async function stepCvSkills(w: Wizard): Promise<void> {
  const { ctx, p } = w;
  const claude = ctx.system.which("claude") !== null;
  const chosen = await p.multiselect<SkillsHome>({
    message: "Which agents should get the apply, tracker and sync-profile skills?",
    options: (Object.keys(SKILLS_HOMES) as SkillsHome[]).map((k) => ({ value: k, label: SKILLS_HOMES[k].label, hint: shown(w, skillsFolder(k, ctx.system.home)) })),
    initial: claude ? ["claude"] : ["agents"],
  });
  for (const k of chosen) {
    const target = skillsFolder(k, ctx.system.home);
    p.log("success", `${installCvSkills(target).join(", ")} in ${shown(w, target)}`);
  }
  if (chosen.length === 0) p.log("info", "Skipped: `otium skills install` adds them later.");
}
