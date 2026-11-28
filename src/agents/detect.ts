// One place that knows the user's agents (issue #109, section 1): which are installed, where
// their config lives, whether our pieces are connected, whether a login is present. It only
// reads: our pieces are added and removed with each agent's own commands (a later slice), so
// the user can see and undo them the same way. A login is reported as present or absent,
// never its contents.

import { readFileSync } from "node:fs";

import { configFolder, findCommand, type Platform } from "./platform.ts";

export const DETECTED_KINDS = ["hermes", "claude", "codex", "antigravity", "opencode"] as const;
export type DetectedKind = (typeof DETECTED_KINDS)[number];

/** One agent's knowledge: its command, its config, the file that proves a login. A table row, not code per agent. */
interface AgentEntry {
  label: string;
  command: string;
  /** The environment variable that moves its config folder, and the default under the home folder. */
  configEnv: string | null;
  configDefault: string[];
  /** Files in the config folder whose presence means signed in (contents never read). */
  loginFiles: string[];
  /** Files in the config folder that name our MCP server when it is connected. */
  mcpFiles: string[];
}

const TABLE: Record<DetectedKind, AgentEntry> = {
  hermes: { label: "Hermes", command: "hermes", configEnv: "HERMES_HOME", configDefault: [".hermes"], loginFiles: [], mcpFiles: ["profiles/otium/config.yaml"] },
  claude: { label: "Claude Code", command: "claude", configEnv: "CLAUDE_CONFIG_DIR", configDefault: [".claude"], loginFiles: [".credentials.json"], mcpFiles: ["settings.json", "plugins/installed_plugins.json"] },
  codex: { label: "Codex", command: "codex", configEnv: "CODEX_HOME", configDefault: [".codex"], loginFiles: ["auth.json"], mcpFiles: ["config.toml"] },
  antigravity: { label: "Antigravity CLI", command: "agy", configEnv: null, configDefault: [".gemini", "config"], loginFiles: [], mcpFiles: ["mcp_config.json"] },
  opencode: { label: "OpenCode", command: "opencode", configEnv: null, configDefault: [".config", "opencode"], loginFiles: [], mcpFiles: ["opencode.json"] },
};

export interface AgentReport {
  kind: DetectedKind;
  label: string;
  installed: { path: string } | null;
  configDir: string | null;
  /** Whether a config of the agent names the pipeline server (our name in a file it owns). */
  connected: { pipeline: boolean };
  /** present: a login file exists; absent: none; unknown: the agent keeps its login elsewhere (an OS store). */
  login: "present" | "absent" | "unknown";
}

/** The marker our MCP entries carry in an agent's config. */
const OUR_SERVER = /(?:job[_-]autopilot|otium)/;

function mentions(p: Platform, file: string): boolean {
  if (!p.exists(file)) return false;
  try {
    return OUR_SERVER.test(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

export function detectAgents(p: Platform): AgentReport[] {
  const sepChar = p.name === "win32" ? "\\" : "/";
  return DETECTED_KINDS.map((kind) => {
    const e = TABLE[kind];
    const found = findCommand(p, e.command);
    const dir = configFolder(p, e.configEnv ? p.env[e.configEnv] : undefined, e.configDefault);
    const inDir = (name: string): string => `${dir}${sepChar}${name.split("/").join(sepChar)}`;
    const dirExists = p.exists(dir);
    const login: AgentReport["login"] = e.loginFiles.length === 0 ? "unknown" : e.loginFiles.some((f) => p.exists(inDir(f))) ? "present" : "absent";
    return {
      kind,
      label: e.label,
      installed: found ? { path: found } : null,
      configDir: dirExists ? dir : null,
      connected: { pipeline: dirExists && e.mcpFiles.some((f) => mentions(p, inDir(f))) },
      login,
    };
  });
}

/** Whether the command of one agent kind is found (the dashboard's "installed" badge). */
export function isInstalled(p: Platform, kind: DetectedKind, commandOverride?: string): boolean {
  return findCommand(p, commandOverride || TABLE[kind].command) !== null;
}
