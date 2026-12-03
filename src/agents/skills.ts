// Reads the shared skill text: one source folder, hermes/skills, that every agent's package is built
// from. Each skill follows the Agent Skills standard (agentskills.io): a SKILL.md with `name`
// (lowercase, hyphens, equal to its folder) and a `description`, optional references/, under
// 500 lines. `checkSkills` enforces that.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository's hermes/skills: the run skill and the apply skill with its references. */
export const SKILLS_DIR = fileURLToPath(new URL("../../hermes/skills", import.meta.url));

/** The line limit the Agent Skills standard sets for a SKILL.md. */
export const MAX_SKILL_LINES = 500;
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export interface Skill {
  /** The folder name, which equals the skill's name. */
  name: string;
  folder: string;
  description: string;
  /** The SKILL.md after its front matter. */
  body: string;
  /** Reference files by name, relative to references/. */
  references: string[];
}

/** The front matter's name and description, and the text after it. */
export function parseSkill(text: string): { name: string | null; description: string | null; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) return { name: null, description: null, body: text };
  const field = (key: string): string | null => {
    const line = new RegExp(`^${key}:\\s*(.+)$`, "m").exec(m[1] ?? "");
    return line ? (line[1] ?? "").trim() : null;
  };
  return { name: field("name"), description: field("description"), body: m[2] ?? "" };
}

/** Reads every skill folder under `dir`; folders without a SKILL.md are skipped. */
export function readSkills(dir: string = SKILLS_DIR): Skill[] {
  return readdirSync(dir)
    .filter((f) => statSync(join(dir, f)).isDirectory() && existsSync(join(dir, f, "SKILL.md")))
    .sort()
    .map((folder) => {
      const parsed = parseSkill(readFileSync(join(dir, folder, "SKILL.md"), "utf8"));
      const refs = join(dir, folder, "references");
      return {
        name: folder,
        folder: join(dir, folder),
        description: parsed.description ?? "",
        body: parsed.body,
        references: existsSync(refs) ? readdirSync(refs).filter((f) => f.endsWith(".md")).sort() : [],
      };
    });
}

/** What breaks the standard, one sentence each; empty when every skill is fine. */
export function checkSkills(dir: string = SKILLS_DIR): string[] {
  const problems: string[] = [];
  const skills = readSkills(dir);
  if (skills.length === 0) problems.push(`no skills in ${dir}`);
  for (const s of skills) {
    const text = readFileSync(join(s.folder, "SKILL.md"), "utf8");
    const parsed = parseSkill(text);
    if (parsed.name === null) problems.push(`${s.name}: SKILL.md has no name in its front matter`);
    else if (parsed.name !== s.name) problems.push(`${s.name}: name is "${parsed.name}" but the folder is "${s.name}"`);
    if (!NAME.test(s.name)) problems.push(`${s.name}: the name must be lowercase letters, digits and hyphens`);
    if (!parsed.description) problems.push(`${s.name}: SKILL.md has no description`);
    const lines = text.split("\n").length;
    if (lines >= MAX_SKILL_LINES) problems.push(`${s.name}: SKILL.md is ${lines} lines; the standard asks for under ${MAX_SKILL_LINES}`);
  }
  return problems;
}
