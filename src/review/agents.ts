// The agent harness a night runs in. The pipeline server owns the run, so any agent that
// has its tools (and the browser tools through the pipeline's proxy) runs the same night,
// and the dashboard shows it the same way: Hermes (the default, on LISA), or Claude Code,
// Antigravity CLI or Codex on the user's own subscription. Each adapter turns "start Hermes with
// this message" into that CLI's headless command, with only the two MCP servers connected
// and the harness's own shell, file and web tools left out where the CLI allows it.
//
// The pipeline's bearer token goes to the agent through an environment variable or, where
// the CLI only reads it from its config, a 0600 file in the services folder; never argv.

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const AGENT_KINDS = ["hermes", "claude", "antigravity", "codex"] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

/** What each agent is called on screen, and whether its headless start was checked against a real night. */
export const AGENT_INFO: Record<AgentKind, { label: string; command: string; note: string }> = {
  hermes: { label: "Hermes", command: "hermes", note: "Runs on LISA with the job-autopilot profile." },
  claude: { label: "Claude Code", command: "claude", note: "Runs on your Claude subscription; only the pipeline and browser tools are allowed." },
  antigravity: { label: "Antigravity CLI", command: "agy", note: "Runs on your Google account in agy's sandbox; it cannot leave out its own tools, so the sandbox restricts the terminal." },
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

/** The headless command that starts `message` in the chosen agent. */
export function agentLaunch(s: LaunchSettings, message: string): AgentLaunch {
  const command = s.command || AGENT_INFO[s.kind].command;
  if (s.kind === "hermes") {
    return { command, args: ["-p", s.hermesProfile, "chat", "-Q", "-s", "job-autopilot-run", "-q", message], env: {}, cwd: s.repo };
  }
  const c = s.connection;
  if (!c) throw new AgentSetupError(`${AGENT_INFO[s.kind].label} needs the pipeline's address and token; start the stack with scripts/autopilot.sh up first.`);
  mkdirSync(s.dir, { recursive: true, mode: 0o700 });
  const prompt = `${message} Read the runbook first: call get_runbook (skill run) on the ${PIPELINE_SERVER} server and follow it.`;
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
        ],
        env: {},
        cwd: s.dir,
      };
    }
    case "antigravity": {
      // agy reads a workspace's MCP servers from .agents/mcp_config.json in its working directory;
      // remote servers use serverUrl, and headers are literal (no environment expansion), so the file is 0600.
      mkdirSync(join(s.dir, ".agents"), { recursive: true, mode: 0o700 });
      secretFile(
        join(s.dir, ".agents", "mcp_config.json"),
        JSON.stringify(
          {
            mcpServers: {
              [PIPELINE_SERVER]: { serverUrl: c.pipelineUrl, headers: { Authorization: `Bearer ${c.token}` } },
              [BROWSER_SERVER]: { serverUrl: c.browserUrl },
            },
          },
          null,
          2,
        ),
      );
      // Headless means no one approves tool calls, and agy cannot leave its own tools out, so its
      // sandbox restricts the terminal. A night outlasts print mode's 5 minute default wait.
      return { command, args: ["--print", prompt, "--dangerously-skip-permissions", "--sandbox", "--print-timeout", "12h"], env: {}, cwd: s.dir };
    }
    case "codex": {
      const toml = (v: string) => JSON.stringify(v);
      return {
        command,
        args: [
          "exec",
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

/** A friendlier name for an MCP client name the pipeline noted (hermes, claude-code, antigravity, ...). */
export function agentLabel(clientName: string): string {
  const n = clientName.toLowerCase();
  if (n.includes("hermes")) return "Hermes";
  if (n.includes("claude")) return n.includes("desktop") || n === "claude-ai" ? "Claude" : "Claude Code";
  if (n.includes("antigravity") || n.includes("agy")) return "Antigravity CLI";
  if (n.includes("codex")) return "Codex";
  if (n.includes("cursor")) return "Cursor";
  return clientName;
}
