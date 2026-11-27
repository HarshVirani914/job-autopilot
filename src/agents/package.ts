// Builds each agent's own package from the one skill source (issue #109, section 2). Pure file
// output into a folder the caller names: the install step (a later slice) hands that folder to
// the agent's own command (`claude plugin install`, a copy into `~/.agents/skills`), so the
// user can see and undo what was added. The pipeline's token is never written here: Claude
// Code's package asks for it through `userConfig` (kept in the OS secure store), Codex reads
// an environment variable named in its config.

import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { HARNESS_NOTE } from "../pipeline/runbook.ts";
import { PIPELINE_SERVER, BROWSER_SERVER } from "../review/agents.ts";
import { readSkills, type Skill } from "./skills.ts";

export const PLUGIN_NAME = "job-autopilot";
export const MARKETPLACE_NAME = "job-autopilot";

export interface PackageOptions {
  /** The skills folder (hermes/skills by default). */
  skillsDir?: string;
  version: string;
  pipelineUrl: string;
  browserUrl: string;
}

/** A skill's SKILL.md for another harness: its front matter, then the note on what Hermes's words mean there, then the text. */
function packagedSkill(skill: Skill): string {
  const front = `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n`;
  return `${front}\n${HARNESS_NOTE}\n${skill.body.replace(/^\n+/, "")}`;
}

function writeSkills(into: string, skills: Skill[]): void {
  for (const s of skills) {
    const folder = join(into, s.name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "SKILL.md"), packagedSkill(s));
    if (s.references.length > 0) cpSync(join(s.folder, "references"), join(folder, "references"), { recursive: true });
  }
}

const json = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;

/**
 * A Claude Code marketplace holding one plugin: `claude plugin marketplace add <out>` then
 * `claude plugin install job-autopilot@job-autopilot --scope user|project|local`.
 */
export function buildClaudePlugin(out: string, o: PackageOptions): { marketplace: string; plugin: string } {
  const skills = readSkills(o.skillsDir);
  const plugin = join(out, "plugin");
  mkdirSync(join(out, ".claude-plugin"), { recursive: true });
  mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
  writeFileSync(
    join(out, ".claude-plugin", "marketplace.json"),
    json({ name: MARKETPLACE_NAME, owner: { name: "Job Autopilot" }, plugins: [{ name: PLUGIN_NAME, source: "./plugin", description: "Runs Job Autopilot's overnight pipeline from Claude Code." }] }),
  );
  writeFileSync(
    join(plugin, ".claude-plugin", "plugin.json"),
    json({
      name: PLUGIN_NAME,
      version: o.version,
      description: "Runs Job Autopilot's overnight job-application pipeline through its MCP tools.",
      userConfig: { pipeline_token: { description: "The pipeline's bearer token (runs/services/pipeline.token)", sensitive: true } },
    }),
  );
  writeFileSync(
    join(plugin, ".mcp.json"),
    json({
      mcpServers: {
        [PIPELINE_SERVER]: { type: "http", url: o.pipelineUrl, headers: { Authorization: "Bearer ${user_config.pipeline_token}" } },
        [BROWSER_SERVER]: { type: "http", url: o.browserUrl },
      },
    }),
  );
  writeSkills(join(plugin, "skills"), skills);
  return { marketplace: out, plugin };
}

/**
 * Codex: the skill folders (for ~/.agents/skills or .agents/skills) and the `codex mcp add`
 * arguments. `codex mcp add` has no flag for a bearer token's environment variable, so the
 * install step shows `tokenConfig` for the user's config.toml (we only read that file).
 */
export function buildCodexPackage(out: string, o: PackageOptions): { skillsDir: string; mcpAdd: string[][]; tokenEnv: string; tokenConfig: string } {
  const skillsDir = join(out, "skills");
  writeSkills(skillsDir, readSkills(o.skillsDir));
  const tokenEnv = "AUTOPILOT_PIPELINE_TOKEN";
  return {
    skillsDir,
    tokenEnv,
    tokenConfig: `[mcp_servers.${PIPELINE_SERVER}]\nbearer_token_env_var = "${tokenEnv}"\n`,
    mcpAdd: [
      ["mcp", "add", PIPELINE_SERVER, "--url", o.pipelineUrl],
      ["mcp", "add", BROWSER_SERVER, "--url", o.browserUrl],
    ],
  };
}

