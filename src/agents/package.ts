// Builds each agent's own package from the one skill source, as plain files in a folder the caller
// names; install.ts hands that folder to the agent's own command. The pipeline's token is never
// written here, except in the Antigravity plugin: Claude Code's package asks for it through
// `userConfig` (kept in the OS secure store) and Codex reads an environment variable named in its config.

import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { HARNESS_NOTE } from "../pipeline/runbook.ts";
import { PIPELINE_SERVER, BROWSER_SERVER } from "../review/agents.ts";
import { readSkills, type Skill } from "./skills.ts";

/** Name of the Claude Code and Antigravity plugin. */
export const PLUGIN_NAME = "otium";
/** Name of the one-plugin Claude Code marketplace. */
export const MARKETPLACE_NAME = "otium";

/** What every package needs: the skills source, the version stamped in, and the two MCP URLs. */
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
 * `claude plugin install otium@otium --scope user|project|local`.
 */
export function buildClaudePlugin(out: string, o: PackageOptions): { marketplace: string; plugin: string } {
  const skills = readSkills(o.skillsDir);
  const plugin = join(out, "plugin");
  mkdirSync(join(out, ".claude-plugin"), { recursive: true });
  mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
  writeFileSync(
    join(out, ".claude-plugin", "marketplace.json"),
    json({ name: MARKETPLACE_NAME, owner: { name: "Otium" }, plugins: [{ name: PLUGIN_NAME, source: "./plugin", description: "Runs Otium's overnight pipeline from Claude Code." }] }),
  );
  writeFileSync(
    join(plugin, ".claude-plugin", "plugin.json"),
    json({
      name: PLUGIN_NAME,
      version: o.version,
      description: "Runs Otium's overnight job-application pipeline through its MCP tools.",
      userConfig: { pipeline_token: { description: "The pipeline's bearer token (Keychain item otium.pipeline-token)", sensitive: true } },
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


/** agy loads only the first 24000 bytes of a skill's body (`agy plugin validate` says so). */
export const AGY_SKILL_BODY_LIMIT = 24_000;

/**
 * Antigravity CLI: a plugin folder for `agy plugin install <path>` (skills plus an MCP config).
 * Remote servers use `serverUrl`; agy's MCP config does not expand variables and its plugins
 * ignore a `variables` block (both from `agy plugin validate`), so the header holds the token
 * literally: the install step builds this folder in a 0600 place, passes it to agy, and
 * deletes it; agy keeps its own copy. A skill whose body is over agy's limit is replaced by a
 * short pointer to the pipeline's get_runbook, which serves the same text whole and current.
 */
export function buildAntigravityPlugin(out: string, o: PackageOptions, token: string): { plugin: string } {
  const plugin = join(out, PLUGIN_NAME);
  mkdirSync(plugin, { recursive: true, mode: 0o700 });
  writeFileSync(join(plugin, "plugin.json"), json({ name: PLUGIN_NAME, version: o.version, description: "Runs Otium's overnight job-application pipeline through its MCP tools." }));
  writeFileSync(
    join(plugin, "mcp_config.json"),
    json({ mcpServers: { [PIPELINE_SERVER]: { serverUrl: o.pipelineUrl, headers: { Authorization: `Bearer ${token}` } }, [BROWSER_SERVER]: { serverUrl: o.browserUrl } } }),
    { mode: 0o600 },
  );
  const skills = readSkills(o.skillsDir).map((s): Skill => {
    if (Buffer.byteLength(s.body) <= AGY_SKILL_BODY_LIMIT) return s;
    const which = s.name === "apply" ? "apply" : "run";
    return { ...s, body: `\nThis skill is too long for Antigravity to load whole. Call get_runbook on the ${PIPELINE_SERVER} server with skill ${which}, and follow what it returns step by step; it is the same text, kept current.\n`, references: [] };
  });
  writeSkills(join(plugin, "skills"), skills);
  return { plugin };
}
