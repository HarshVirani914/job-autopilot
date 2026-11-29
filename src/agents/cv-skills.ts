// Installs the manual skills (tailoring by hand, tracker and profile syncs through the `otium cv` and
// `otium tracker` commands) into the folder an agent reads skills from. They work in the user's own agent
// with no pipeline, browser or model proxy, so they live in cv-skills/, apart from hermes/skills.
// Claude Code reads .claude/skills; agents that follow the Agent Skills standard read .agents/skills.

import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { readSkills } from "./skills.ts";

/** The repository folder holding the manual skills. */
export const CV_SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "cv-skills");

export type SkillsHome = "claude" | "agents";

export const SKILLS_HOMES: Record<SkillsHome, { label: string; folder: string[] }> = {
  claude: { label: "Claude Code", folder: [".claude", "skills"] },
  agents: { label: "Codex, Antigravity, OpenCode and other agents", folder: [".agents", "skills"] },
};

/** Where an agent reads skills: under the user's home, or under `project` for one project only. */
export function skillsFolder(agent: SkillsHome, home: string, project?: string): string {
  return join(project ?? home, ...SKILLS_HOMES[agent].folder);
}

/** Copies every manual skill into `target`, replacing an older copy; returns the skill names. */
export function installCvSkills(target: string, from: string = CV_SKILLS_DIR): string[] {
  mkdirSync(target, { recursive: true });
  const names: string[] = [];
  for (const skill of readSkills(from)) {
    const dest = join(target, skill.name);
    rmSync(dest, { recursive: true, force: true });
    cpSync(skill.folder, dest, { recursive: true });
    names.push(skill.name);
  }
  return names;
}

/** Removes the manual skills from `target`; returns the names that were there. */
export function removeCvSkills(target: string, from: string = CV_SKILLS_DIR): string[] {
  const removed: string[] = [];
  for (const skill of readSkills(from)) {
    const dest = join(target, skill.name);
    if (!existsSync(dest)) continue;
    rmSync(dest, { recursive: true, force: true });
    removed.push(skill.name);
  }
  return removed;
}
