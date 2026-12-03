// Builds each agent's own package from the one skill source, as plain files in a folder the caller
// names; install.ts hands that folder to the agent's own command. The pipeline's token is never
// written here, except in the Antigravity plugin: Claude Code's package asks for it through
// `userConfig` (kept in the OS secure store) and Codex reads an environment variable named in its config.

import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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

function writeSkills(into: string, skills: Skill[]): void {
  for (const s of skills) {
    const folder = join(into, s.name);
    mkdirSync(folder, { recursive: true });
    cpSync(join(s.folder, "SKILL.md"), join(folder, "SKILL.md"));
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
    json({ name: MARKETPLACE_NAME, owner: { name: "Otium" }, plugins: [{ name: PLUGIN_NAME, source: "./plugin", description: "Runs Otium's pipeline from Claude Code." }] }),
  );
  writeFileSync(
    join(plugin, ".claude-plugin", "plugin.json"),
    json({
      name: PLUGIN_NAME,
      version: o.version,
      description: "Runs Otium's job-application pipeline through its MCP tools.",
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


/**
 * Antigravity CLI: a plugin folder for `agy plugin install <path>` (skills plus an MCP config).
 * Remote servers use `serverUrl`; agy's MCP config does not expand variables and its plugins
 * ignore a `variables` block (both from `agy plugin validate`), so the header holds the token
 * literally: the install step builds this folder in a 0600 place, passes it to agy, and
 * deletes it; agy keeps its own copy.
 */
export function buildAntigravityPlugin(out: string, o: PackageOptions, token: string): { plugin: string } {
  const plugin = join(out, PLUGIN_NAME);
  mkdirSync(plugin, { recursive: true, mode: 0o700 });
  writeFileSync(join(plugin, "plugin.json"), json({ name: PLUGIN_NAME, version: o.version, description: "Runs Otium's job-application pipeline through its MCP tools." }));
  writeFileSync(
    join(plugin, "mcp_config.json"),
    json({ mcpServers: { [PIPELINE_SERVER]: { serverUrl: o.pipelineUrl, headers: { Authorization: `Bearer ${token}` } }, [BROWSER_SERVER]: { serverUrl: o.browserUrl } } }),
    { mode: 0o600 },
  );
  writeSkills(join(plugin, "skills"), readSkills(o.skillsDir));
  return { plugin };
}
