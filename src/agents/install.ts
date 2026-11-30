// Installs and removes Otium in an agent with the agent's own commands, so the user can see and
// undo what was added the same way. It never edits an agent's config file; where the agent's CLI
// cannot do a step (Codex's token variable), the result carries the lines for the user to add.
// Commands run through the `Run` seam, which tests fake.

import { cpSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { buildAntigravityPlugin, buildClaudePlugin, buildCodexPackage, MARKETPLACE_NAME, PLUGIN_NAME, type PackageOptions } from "./package.ts";
import { PIPELINE_SERVER, BROWSER_SERVER } from "../review/agents.ts";

export type Run = (command: string, args: string[], options?: { cwd?: string }) => Promise<{ code: number; stdout: string; stderr: string }>;

export type Scope = "user" | "project" | "local";

export interface InstallTarget {
  command: string;
  scope: Scope;
  /** The project folder, for the project and local scopes. */
  project?: string;
  /** A folder to build the package in (removed after). */
  work: string;
  home: string;
  run: Run;
  options: PackageOptions;
}

export interface InstallResult {
  ok: boolean;
  /** What was done, one line each, in the order it ran. */
  steps: string[];
  /** Lines the user must add themselves, because the agent's CLI has no command for it. */
  todo: string[];
  error?: string;
}

const fail = (steps: string[], error: string, todo: string[] = []): InstallResult => ({ ok: false, steps, todo, error });

function needsProject(t: InstallTarget): string | null {
  return t.scope !== "user" && !t.project ? `the ${t.scope} scope needs a project folder` : null;
}

/** Adds the marketplace, then installs the plugin at `scope`; an already-added marketplace is fine. */
export async function installClaude(t: InstallTarget): Promise<InstallResult> {
  const steps: string[] = [];
  const missing = needsProject(t);
  if (missing) return fail(steps, missing);
  const { marketplace } = buildClaudePlugin(t.work, t.options);
  const cwd = t.project;
  const add = await t.run(t.command, ["plugin", "marketplace", "add", marketplace], { cwd });
  steps.push(`${t.command} plugin marketplace add ${marketplace}`);
  if (add.code !== 0 && !/already/i.test(add.stderr + add.stdout)) return fail(steps, `marketplace add failed: ${firstLine(add)}`);
  const install = await t.run(t.command, ["plugin", "install", `${PLUGIN_NAME}@${MARKETPLACE_NAME}`, "--scope", t.scope], { cwd });
  steps.push(`${t.command} plugin install ${PLUGIN_NAME}@${MARKETPLACE_NAME} --scope ${t.scope}`);
  if (install.code !== 0) return fail(steps, `plugin install failed: ${firstLine(install)}`);
  return { ok: true, steps, todo: ["Claude Code asks for the pipeline token the first time the plugin loads (Keychain item otium.pipeline-token); it keeps it in the OS secure store."] };
}

/** Uninstalls the plugin at `scope`; a failing command is returned as an error result. */
export async function uninstallClaude(t: Pick<InstallTarget, "command" | "scope" | "project" | "run">): Promise<InstallResult> {
  const steps: string[] = [];
  const r = await t.run(t.command, ["plugin", "uninstall", `${PLUGIN_NAME}@${MARKETPLACE_NAME}`, "--scope", t.scope], { cwd: t.project });
  steps.push(`${t.command} plugin uninstall ${PLUGIN_NAME}@${MARKETPLACE_NAME} --scope ${t.scope}`);
  return r.code === 0 ? { ok: true, steps, todo: [] } : fail(steps, `plugin uninstall failed: ${firstLine(r)}`);
}

/** Codex: the skill folders into the agent skills folder, then `codex mcp add` for both servers. The token variable is the user's to add. */
export async function installCodex(t: InstallTarget): Promise<InstallResult> {
  const steps: string[] = [];
  const missing = needsProject(t);
  if (missing) return fail(steps, missing);
  const pkg = buildCodexPackage(t.work, t.options);
  const target = skillsTarget(t);
  for (const name of readdirSync(pkg.skillsDir)) {
    cpSync(join(pkg.skillsDir, name), join(target, name), { recursive: true });
    steps.push(`copied skill ${name} to ${target}`);
  }
  for (const args of pkg.mcpAdd) {
    const r = await t.run(t.command, args);
    steps.push(`${t.command} ${args.join(" ")}`);
    if (r.code !== 0 && !/already/i.test(r.stderr + r.stdout)) return fail(steps, `codex mcp add failed: ${firstLine(r)}`);
  }
  const todo = [`Add to your Codex config.toml, and export ${pkg.tokenEnv} (the Keychain item otium.pipeline-token: \`security find-generic-password -a "$USER" -s otium.pipeline-token -w\`) where Codex starts:\n${pkg.tokenConfig}`];
  if (t.scope !== "user") todo.push(`Codex added the servers to your user config; the ${t.scope} scope applies to the skills only.`);
  return { ok: true, steps, todo };
}

/** Removes both MCP servers (not-found is fine) and our skill folders; fails on any other CLI error. */
export async function uninstallCodex(t: Pick<InstallTarget, "command" | "scope" | "project" | "home" | "run" | "options">): Promise<InstallResult> {
  const steps: string[] = [];
  for (const name of [PIPELINE_SERVER, BROWSER_SERVER]) {
    const r = await t.run(t.command, ["mcp", "remove", name]);
    steps.push(`${t.command} mcp remove ${name}`);
    if (r.code !== 0 && !/not found|no such|unknown/i.test(r.stderr + r.stdout)) return fail(steps, `codex mcp remove failed: ${firstLine(r)}`);
  }
  const target = skillsTarget({ ...t, work: "" } as InstallTarget);
  for (const name of ["otium-run", "apply"]) {
    const dir = join(target, name);
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
      steps.push(`removed skill ${name} from ${target}`);
    }
  }
  return { ok: true, steps, todo: [] };
}

/** Antigravity: `agy plugin install <folder>` with a folder built just now and removed after, since its MCP config holds the token (agy does not expand variables). */
export async function installAntigravity(t: InstallTarget & { token: string }): Promise<InstallResult> {
  const steps: string[] = [];
  const { plugin } = buildAntigravityPlugin(t.work, t.options, t.token);
  try {
    const check = await t.run(t.command, ["plugin", "validate", plugin]);
    steps.push(`${t.command} plugin validate ${plugin}`);
    if (check.code !== 0) return fail(steps, `plugin validate failed: ${firstLine(check)}`);
    const r = await t.run(t.command, ["plugin", "install", plugin]);
    steps.push(`${t.command} plugin install ${plugin}`);
    if (r.code !== 0) return fail(steps, `plugin install failed: ${firstLine(r)}`);
    return { ok: true, steps, todo: [] };
  } finally {
    rmSync(t.work, { recursive: true, force: true });
  }
}

/** Uninstalls the plugin through the agent's CLI. */
export async function uninstallAntigravity(t: Pick<InstallTarget, "command" | "run">): Promise<InstallResult> {
  const r = await t.run(t.command, ["plugin", "uninstall", PLUGIN_NAME]);
  const steps = [`${t.command} plugin uninstall ${PLUGIN_NAME}`];
  return r.code === 0 ? { ok: true, steps, todo: [] } : fail(steps, `plugin uninstall failed: ${firstLine(r)}`);
}

/**
 * OpenCode reads skills from ~/.agents/skills (and .agents/skills in a project), the same
 * folders Codex uses, so the skills are copied there. Its MCP entry is shown for the user's
 * opencode.json instead of written: the file's schema differs between OpenCode versions
 * and this module only reads agent configs. The token goes by `{env:...}`, never literally.
 */
export async function installOpenCode(t: InstallTarget): Promise<InstallResult> {
  const steps: string[] = [];
  const missing = needsProject(t);
  if (missing) return fail(steps, missing);
  const pkg = buildCodexPackage(t.work, t.options);
  try {
    const target = skillsTarget(t);
    for (const name of readdirSync(pkg.skillsDir)) {
      cpSync(join(pkg.skillsDir, name), join(target, name), { recursive: true });
      steps.push(`copied skill ${name} to ${target}`);
    }
  } finally {
    rmSync(t.work, { recursive: true, force: true });
  }
  const entry = {
    mcp: {
      [PIPELINE_SERVER]: { type: "remote", url: t.options.pipelineUrl, headers: { Authorization: `Bearer {env:${pkg.tokenEnv}}` } },
      [BROWSER_SERVER]: { type: "remote", url: t.options.browserUrl },
    },
  };
  return {
    ok: true,
    steps,
    todo: [`Add this to your opencode.json (~/.config/opencode/opencode.json for all projects) and export ${pkg.tokenEnv} (the Keychain item otium.pipeline-token: \`security find-generic-password -a "$USER" -s otium.pipeline-token -w\`) where OpenCode starts. OpenCode versions differ in this file's layout; \`opencode mcp add\` writes the right one if this does not load:\n${JSON.stringify(entry, null, 2)}`],
  };
}

/** Removes our skill folders; the opencode.json entries are left for the user, since we never edit that file. */
export async function uninstallOpenCode(t: Pick<InstallTarget, "scope" | "project" | "home">): Promise<InstallResult> {
  const steps: string[] = [];
  const target = skillsTarget(t);
  for (const name of ["otium-run", "apply"]) {
    const dir = join(target, name);
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
      steps.push(`removed skill ${name} from ${target}`);
    }
  }
  return { ok: true, steps, todo: [`Remove the ${PIPELINE_SERVER} and ${BROWSER_SERVER} entries from your opencode.json yourself; this tool does not edit it.`] };
}

function skillsTarget(t: Pick<InstallTarget, "scope" | "project" | "home">): string {
  return t.scope === "user" ? join(t.home, ".agents", "skills") : join(t.project ?? t.home, ".agents", "skills");
}

function firstLine(r: { stdout: string; stderr: string }): string {
  return ((r.stderr || r.stdout).split("\n").find((l) => l.trim() !== "") ?? "no output").trim();
}
