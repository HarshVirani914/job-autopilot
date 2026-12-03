// The harness plugins of the core: the same skill text and the service's address, installed
// into Claude Code or Codex with the harness's own commands. Owns what a plugin holds and the
// install and removal; the harness's config is changed only by its own commands, no model is
// chosen, and the pipeline's token is written nowhere.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { findCommand, realPlatform } from "../agents/platform.ts";
import { Refusal } from "./refusal.ts";

export const PLUGIN_HARNESSES = ["claude", "codex", "opencode"] as const;
/** The harnesses Otium can also start headless. */
export const HEADLESS_HARNESSES = ["claude", "codex"] as const;
export type HeadlessHarness = (typeof HEADLESS_HARNESSES)[number];
export type PluginHarness = (typeof PLUGIN_HARNESSES)[number];

export const HARNESS_LABELS: Record<PluginHarness, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode" };

/** The name of the plugin, of its marketplace and of Otium's server as a harness lists it. */
const NAME = "otium-core";
const BROWSER_NAME = "otium-browser";
const TOKEN_ENV = "AUTOPILOT_PIPELINE_TOKEN";
/** The skills every harness gets, byte for byte. */
const SKILLS = ["otium-core", "apply"];
const SKILLS_SOURCE = new URL("../../hermes/skills/", import.meta.url).pathname;

/** Prints the request header when the harness connects, so that the plugin holds no token. Claude Code does not pass its own environment on to the helper, so in practice the Keychain answers. */
const HEADERS_HELPER = `printf '{"Authorization":"Bearer %s"}' "\${${TOKEN_ENV}:-$(/usr/bin/security find-generic-password -a "$USER" -s otium.pipeline-token -w)}"`;

type Env = Record<string, string | undefined>;

export type Installed = { harness: PluginHarness; folder: string; steps: string[]; notes: string[] };

export type Target = { harness: PluginHarness; command: string; home: string; env: Env; dataDir: string; urls: { core: string; browser: string } };

/** Where a harness and the service are, from the environment; refused when the harness is not found. */
export function targetOf(harness: PluginHarness, dataDir: string, env: Env): Target {
  const full: Env = { ...process.env, ...env };
  const home = full["HOME"] || homedir();
  const named = full[`AUTOPILOT_${harness.toUpperCase()}_COMMAND`] || harness;
  const command = findCommand(realPlatform(full, home), named);
  if (!command) throw new Refusal(`${HARNESS_LABELS[harness]} is not found on this computer (looked for ${named}). Install it, then try again.`);
  const pipeline = full["AUTOPILOT_PIPELINE_MCP_URL"] || "http://127.0.0.1:8930/mcp";
  return { harness, command, home, env: full, dataDir: resolve(dataDir), urls: { core: new URL("/core/mcp", pipeline).href, browser: full["PLAYWRIGHT_MCP_URL"] || "http://127.0.0.1:8932/mcp" } };
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

function writeSkills(into: string): void {
  for (const skill of SKILLS) {
    rmSync(join(into, skill), { recursive: true, force: true });
    cpSync(join(SKILLS_SOURCE, skill), join(into, skill), { recursive: true });
  }
}

/** A version that changes when what the plugin holds does, which is how a harness knows to take it anew. */
function versionOf(urls: Target["urls"]): string {
  const release = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
  const hash = createHash("sha256").update(JSON.stringify(urls)).update(HEADERS_HELPER);
  for (const skill of SKILLS) {
    for (const file of readdirSync(join(SKILLS_SOURCE, skill), { recursive: true, encoding: "utf8" }).sort()) {
      const path = join(SKILLS_SOURCE, skill, file);
      if (statSync(path).isFile()) hash.update(file).update(readFileSync(path));
    }
  }
  return `${release}-${hash.digest("hex").slice(0, 8)}`;
}

/** A Claude Code marketplace holding the one plugin; it stays on disk, since the harness refers back to it. */
function buildClaude(folder: string, urls: Target["urls"]): void {
  rmSync(folder, { recursive: true, force: true });
  const plugin = join(folder, "plugin");
  mkdirSync(join(folder, ".claude-plugin"), { recursive: true });
  mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
  const about = "Works Otium's job-application runs through its tools.";
  writeFileSync(join(folder, ".claude-plugin", "marketplace.json"), json({ name: NAME, owner: { name: "Otium" }, plugins: [{ name: NAME, source: "./plugin", description: about }] }));
  writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), json({ name: NAME, version: versionOf(urls), description: about }));
  writeFileSync(join(plugin, ".mcp.json"), json({ mcpServers: { otium: { type: "http", url: urls.core, headersHelper: HEADERS_HELPER }, browser: { type: "http", url: urls.browser } } }));
  writeSkills(join(plugin, "skills"));
}

/** Runs the harness's own command; a failure that is not `fine` is refused with what the harness said. */
function runner(t: Target, steps: string[]) {
  return (args: string[], fine?: RegExp): Promise<void> =>
    new Promise((done, failed) => {
      execFile(t.command, args, { env: t.env as NodeJS.ProcessEnv, cwd: t.dataDir, timeout: 120_000 }, (error, stdout, stderr) => {
        steps.push(`${t.harness} ${args.join(" ")}`);
        if (!error || fine?.test(stderr + stdout)) return done();
        const said = (stderr || stdout || error.message).split("\n").find((l) => l.trim() !== "") ?? "";
        failed(new Refusal(`${t.harness} ${args.join(" ")} failed: ${said.trim()}`));
      });
    });
}

const ABSENT = /not found|not installed|no such|unknown|does not exist/i;

const skillsHome = (t: Target): string => join(t.home, ".agents", "skills");

/** A skill folder Otium may write over or remove: one it wrote, which is to say one that speaks of Otium. */
function ours(folder: string): boolean {
  const file = join(folder, "SKILL.md");
  return existsSync(file) && /otium/i.test(readFileSync(file, "utf8"));
}

function checkSkillsFree(t: Target): void {
  for (const skill of SKILLS) {
    const there = join(skillsHome(t), skill);
    if (existsSync(there) && !ours(there)) throw new Refusal(`${there} holds a skill that is not Otium's. Move it elsewhere, then install again.`);
  }
}

/** Installs the plugin, replacing an earlier install of it; refused when a harness command fails or a skill of the user's is in the way. */
export async function installPlugin(t: Target): Promise<Installed> {
  const steps: string[] = [];
  const run = runner(t, steps);
  if (t.harness === "claude") {
    const folder = join(t.dataDir, ".plugins", "claude");
    buildClaude(folder, t.urls);
    // Removing the marketplace takes the earlier install with it, so each install starts clean.
    await run(["plugin", "marketplace", "remove", NAME], ABSENT);
    await run(["plugin", "marketplace", "add", folder]);
    await run(["plugin", "install", `${NAME}@${NAME}`, "--scope", "user"]);
    return { harness: t.harness, folder, steps, notes: ["The plugin reads the pipeline token from your Keychain item otium.pipeline-token each time Claude Code connects; macOS may ask once to allow it.", `A run from the terminal: claude -p "Do a dry run with the otium-core skill." --allowedTools "mcp__plugin_${NAME}_otium,mcp__plugin_${NAME}_browser"`] };
  }
  checkSkillsFree(t);
  const folder = skillsHome(t);
  writeSkills(folder);
  steps.push(`copied the skills ${SKILLS.join(" and ")} to ${folder}`);
  if (t.harness === "opencode") {
    // OpenCode's config differs between its versions and is the user's file, so it is shown, not written.
    const entry = { mcp: { [NAME]: { type: "remote", url: t.urls.core, headers: { Authorization: `Bearer {env:${TOKEN_ENV}}` } }, [BROWSER_NAME]: { type: "remote", url: t.urls.browser } } };
    return { harness: t.harness, folder, steps, notes: [`Add this to ~/.config/opencode/opencode.json and set ${TOKEN_ENV} where OpenCode starts (the Keychain item otium.pipeline-token): ${JSON.stringify(entry)}`] };
  }
  await run(["mcp", "add", NAME, "--url", t.urls.core, "--bearer-token-env-var", TOKEN_ENV]);
  await run(["mcp", "add", BROWSER_NAME, "--url", t.urls.browser]);
  return { harness: t.harness, folder, steps, notes: [`Codex reads the token from ${TOKEN_ENV}. Start it so: ${TOKEN_ENV}="$(security find-generic-password -s otium.pipeline-token -w)" codex`] };
}

/** Takes out what `installPlugin` put in, and nothing else; `keepSkills` leaves the shared skills folder to another harness that uses it. */
export async function removePlugin(t: Target, keepSkills = false): Promise<Installed> {
  const steps: string[] = [];
  const run = runner(t, steps);
  if (t.harness === "claude") {
    const folder = join(t.dataDir, ".plugins", "claude");
    await run(["plugin", "marketplace", "remove", NAME], ABSENT);
    rmSync(folder, { recursive: true, force: true });
    return { harness: t.harness, folder, steps, notes: [] };
  }
  const folder = skillsHome(t);
  if (t.harness === "codex") {
    await run(["mcp", "remove", NAME], ABSENT);
    await run(["mcp", "remove", BROWSER_NAME], ABSENT);
  }
  const notes = t.harness === "opencode" ? [`Take the ${NAME} and ${BROWSER_NAME} entries out of your opencode.json.`] : [];
  for (const skill of keepSkills ? [] : SKILLS) {
    if (!ours(join(folder, skill))) continue;
    rmSync(join(folder, skill), { recursive: true, force: true });
    steps.push(`removed the skill ${skill} from ${folder}`);
  }
  return { harness: t.harness, folder, steps, notes };
}
