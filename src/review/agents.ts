// The agent harness a night runs in. The pipeline server owns the run, so any agent that
// has its tools (and the browser tools through the pipeline's proxy) runs the same night,
// and the dashboard shows it the same way: Hermes (the default, on LISA), or Claude Code,
// Gemini CLI or Codex on the user's own subscription. Each adapter turns "start Hermes with
// this message" into that CLI's headless command, with only the two MCP servers connected
// and the harness's own shell, file and web tools left out where the CLI allows it.
//
// The pipeline's bearer token goes to the agent through an environment variable or, where
// the CLI only reads it from its config, a 0600 file in the services folder; never argv.

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const AGENT_KINDS = ["hermes", "claude", "gemini", "codex"] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

/** What each agent is called on screen, and whether its headless start was checked against a real night. */
export const AGENT_INFO: Record<AgentKind, { label: string; command: string; note: string }> = {
  hermes: { label: "Hermes", command: "hermes", note: "Runs on LISA with the job-autopilot profile." },
  claude: { label: "Claude Code", command: "claude", note: "Runs on your Claude subscription; only the pipeline and browser tools are allowed." },
  gemini: { label: "Gemini CLI", command: "gemini", note: "Runs on your Gemini account; shell, file and web tools are left out." },
  codex: { label: "Codex", command: "codex", note: "Runs on your OpenAI account, read-only sandbox, no approval prompts." },
};

export function isAgentKind(v: unknown): v is AgentKind {
  return typeof v === "string" && (AGENT_KINDS as readonly string[]).includes(v);
}

/** Where another agent reaches the stack: the same two MCP servers Hermes's profile names. */
export interface AgentConnection {
  /** The pipeline server over HTTP, e.g. http://127.0.0.1:8930/mcp. */
  pipelineUrl: string;
  /** Its bearer token (the launcher's, for this stack). */
  token: string;
  /** Playwright MCP through the pipeline's redacting browser proxy, e.g. http://127.0.0.1:8932/mcp. */
  browserUrl: string;
}

export interface AgentLaunch {
  command: string;
  args: string[];
  /** Added to the review server's environment for the child. */
  env: Record<string, string>;
  cwd: string;
}

export interface LaunchSettings {
  kind: AgentKind;
  /** The command to run (a name on PATH or a path); the kind's own when empty. */
  command: string;
  /** Hermes's profile (job-autopilot). */
  hermesProfile: string;
  /** The repository, where Hermes starts. */
  repo: string;
  /** A folder of the agent's own (configs, working directory) under the services folder. */
  dir: string;
  /** Needed by every agent but Hermes, whose profile already has it. */
  connection: AgentConnection | null;
}

/** MCP server names every adapter uses, so the tools read mcp__job_autopilot__start_run and so on. */
export const PIPELINE_SERVER = "job_autopilot";
export const BROWSER_SERVER = "browser";
const TOKEN_ENV = "AUTOPILOT_PIPELINE_TOKEN";

/** How the dashboard chat runs an agent: its output as events to show live, a session to go on with, a model. */
export interface ChatLaunchOptions {
  /** Machine-readable output where the CLI has it (Claude stream-json, Codex JSON lines); plain text otherwise. */
  stream: boolean;
  /** Claude Code's session to resume, for the next message of a conversation. */
  resume?: string | null;
  /** A model other than the agent's own default. */
  model?: string | null;
}

/** How the chat reads a CLI's stdout. */
export type OutputFormat = "claude-stream" | "codex-json" | "text";

export function outputFormat(kind: AgentKind): OutputFormat {
  return kind === "claude" ? "claude-stream" : kind === "codex" ? "codex-json" : "text";
}

/**
 * The headless command that starts `message` in the chosen agent; with `chat`, for one turn of
 * the dashboard chat (the message is the user's own, and the runbook note is added only to
 * the night-starting messages the dashboard sends).
 */
export function agentLaunch(s: LaunchSettings, message: string, chat: ChatLaunchOptions | null = null): AgentLaunch {
  const command = s.command || AGENT_INFO[s.kind].command;
  if (s.kind === "hermes") {
    return { command, args: ["-p", s.hermesProfile, "chat", "-Q", "-s", "job-autopilot-run", "-q", message], env: {}, cwd: s.repo };
  }
  const c = s.connection;
  if (!c) throw new AgentSetupError(`${AGENT_INFO[s.kind].label} needs the pipeline's address and token; start the stack with scripts/autopilot.sh up first.`);
  mkdirSync(s.dir, { recursive: true, mode: 0o700 });
  const prompt = chat ? message : `${message} Read the runbook first: call get_runbook (skill run) on the ${PIPELINE_SERVER} server and follow it.`;
  const model = chat?.model ? chat.model : null;
  switch (s.kind) {
    case "claude": {
      const file = join(s.dir, "mcp.json");
      secretFile(
        file,
        JSON.stringify(
          {
            mcpServers: {
              [PIPELINE_SERVER]: { type: "http", url: c.pipelineUrl, headers: { Authorization: `Bearer ${c.token}` } },
              [BROWSER_SERVER]: { type: "http", url: c.browserUrl },
            },
          },
          null,
          2,
        ),
      );
      return {
        command,
        args: [
          "-p",
          prompt,
          "--mcp-config",
          file,
          "--strict-mcp-config",
          "--permission-mode",
          "dontAsk",
          "--allowedTools",
          `mcp__${PIPELINE_SERVER},mcp__${BROWSER_SERVER},Task,TodoWrite`,
          "--disallowedTools",
          "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch",
          ...(chat?.stream ? ["--output-format", "stream-json", "--verbose"] : []),
          ...(chat?.resume ? ["--resume", chat.resume] : []),
          ...(model ? ["--model", model] : []),
        ],
        env: {},
        cwd: s.dir,
      };
    }
    case "gemini": {
      // Gemini CLI reads MCP servers from .gemini/settings.json in its working directory.
      mkdirSync(join(s.dir, ".gemini"), { recursive: true, mode: 0o700 });
      secretFile(
        join(s.dir, ".gemini", "settings.json"),
        JSON.stringify(
          {
            mcpServers: {
              [PIPELINE_SERVER]: { httpUrl: c.pipelineUrl, headers: { Authorization: `Bearer ${c.token}` }, trust: true, timeout: 420_000 },
              [BROWSER_SERVER]: { httpUrl: c.browserUrl, trust: true, timeout: 120_000 },
            },
            excludeTools: ["run_shell_command", "write_file", "replace", "web_fetch", "google_web_search", "save_memory"],
          },
          null,
          2,
        ),
      );
      return { command, args: ["-p", prompt, "--allowed-mcp-server-names", PIPELINE_SERVER, BROWSER_SERVER, ...(model ? ["-m", model] : [])], env: {}, cwd: s.dir };
    }
    case "codex": {
      const toml = (v: string) => JSON.stringify(v);
      return {
        command,
        args: [
          "exec",
          ...(chat?.stream ? ["--json"] : []),
          ...(model ? ["-m", model] : []),
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "-c",
          `approval_policy=${toml("never")}`,
          "-c",
          `mcp_servers.${PIPELINE_SERVER}.url=${toml(c.pipelineUrl)}`,
          "-c",
          `mcp_servers.${PIPELINE_SERVER}.bearer_token_env_var=${toml(TOKEN_ENV)}`,
          "-c",
          `mcp_servers.${PIPELINE_SERVER}.tool_timeout_sec=420`,
          "-c",
          `mcp_servers.${BROWSER_SERVER}.url=${toml(c.browserUrl)}`,
          prompt,
        ],
        env: { [TOKEN_ENV]: c.token },
        cwd: s.dir,
      };
    }
  }
}

function secretFile(path: string, text: string): void {
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export class AgentSetupError extends Error {
  override name = "AgentSetupError";
}

/** A friendlier name for an MCP client name the pipeline noted (hermes, claude-code, gemini-cli-mcp-client, ...). */
export function agentLabel(clientName: string): string {
  const n = clientName.toLowerCase();
  if (n === "job-autopilot-dashboard") return "Dashboard chat";
  if (n.includes("hermes")) return "Hermes";
  if (n.includes("claude")) return n.includes("desktop") || n === "claude-ai" ? "Claude" : "Claude Code";
  if (n.includes("gemini")) return "Gemini CLI";
  if (n.includes("codex")) return "Codex";
  if (n.includes("cursor")) return "Cursor";
  return clientName;
}
