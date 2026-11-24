// The Hermes job profile (issue #27): the thin harness adapter. It turns the launcher's
// settings into Hermes Agent's config.yaml for the `job-autopilot` profile. The pipeline server
// and Playwright (through the pipeline's redacting proxy) are the only tools the job
// profile has; docs/hermes.md records what each setting does in Hermes and how that was
// checked.

export const PROFILE_NAME = "job-autopilot";

/**
 * Every Hermes 0.23.1 toolset that drives a browser, the desktop or the Hermes.app window,
 * runs commands or code, reads or writes files, reaches the web, keeps memory across runs,
 * schedules work or talks to other services. `agent.disabled_toolsets` is subtracted last,
 * from every session's tools (desktop, cron, delegated children), whatever turned them on.
 */
export const DISABLED_TOOLSETS: readonly string[] = [
  "browser", "computer_use", "desktop_ui", "project", "catalog", "terminal", "file", "code_execution",
  "web", "search", "x_search", "vision", "video", "image_gen", "video_gen", "tts", "cronjob", "kanban",
  "connections", "memory", "session_search", "clarify", "discord", "discord_admin", "feishu_doc", "feishu_drive",
];

/** The built-in toolsets the job profile keeps: loading skills, a task list, and delegation. */
/** How much the model thinks before it answers (Hermes agent.reasoning_effort); the apply steps judge fit and answers, so high. */
export const REASONING_EFFORT = "high";

/** Hermes agent.auto_recovery_cycles: how many more rounds of retries a model call gets while LISA is down (see lockedDown). */
export const AUTO_RECOVERY_CYCLES = 200;

export const BUILTIN_TOOLSETS: readonly string[] = ["skills", "todo", "delegation"];

/** Playwright MCP tools left out (0.0.84 renamed browser_run_code to browser_run_code_unsafe): a page script could read a password back past the proxy's redaction. */
export const PLAYWRIGHT_EXCLUDED: readonly string[] = ["browser_evaluate", "browser_run_code", "browser_run_code_unsafe", "browser_install"];

/**
 * Pipeline tools the run's agents never call (no skill or runbook names them): reading
 * state for the review UI or a person, registry upkeep, retention and the old one-shot
 * discovery. Hermes sends every tool's description with every model call to every agent
 * and cannot give a delegated child fewer tools, so these are left out of the job
 * profile; other MCP clients still see them.
 */
export const PIPELINE_EXCLUDED: readonly string[] = [
  "get_application",
  "get_draft",
  "get_registry",
  "get_replies",
  "get_run_timings",
  "import_registry",
  "run_discovery",
  "run_retention",
  "stage_documents",
  "validate_registry",
];

/** Characters of one MCP answer the agent gets whole (Hermes's own ceiling); the browser proxy cuts pages to fit below it. */
const MCP_RESULT_CHARS = 100_000;

/** Seconds Hermes waits for one pipeline tool call: a cv command may run 300 s and a wait 60 s (#81), Hermes's own deadline is 420 s. */
const PIPELINE_TIMEOUT = 400;

/** How Hermes reaches the pipeline server: a stdio subprocess (development), or its own process over HTTP (the launcher). */
export type PipelineServer =
  | { transport: "stdio"; command: string; args: string[]; env: string[] }
  | { transport: "http"; url: string; tokenEnv: string };

export interface JobProfileOptions {
  pipeline: PipelineServer;
  /** Playwright MCP as the pipeline's browser proxy serves it. */
  playwrightUrl: string;
  /** The pipeline's LISA proxy, OpenAI-compatible (`.../v1`). */
  modelUrl: string;
  model: string;
  visionModel: string;
  /** Read-only skill folders: this repository's hermes/skills (orchestration and apply). */
  skillDirs: string[];
}

type Config = Record<string, unknown>;

/** Settings both profiles share: no terminal on the host, every command denied, nothing waits for an answer. */
function lockedDown(toolsets: string[]): Config {
  return {
    platform_toolsets: { cli: toolsets, cron: toolsets },
    agent: {
      disabled_toolsets: [...DISABLED_TOOLSETS],
      reasoning_effort: REASONING_EFFORT,
      // While LISA is down the pipeline's proxy holds each model call up to 240 s, then
      // answers 503 with Retry-After. Hermes retries a call 3 times, then waits and tries
      // again in recovery cycles (15, 30, then 60 s apart, or Retry-After up to 120 s). Each
      // cycle with LISA down takes about 13 minutes, so 200 cycles keep an agent waiting for
      // LISA well past a night instead of ending its turn (which stopped the browser agent).
      api_max_retries: 3,
      auto_recovery_cycles: AUTO_RECOVERY_CYCLES,
    },
    terminal: {
      // The terminal toolset is off and every approval is denied; should a command ever get
      // through, this backend runs it in a throwaway container with nothing of the Mac mounted.
      backend: "docker",
      docker_mount_cwd_to_workspace: false,
      docker_forward_env: [],
    },
    approvals: {
      mode: "manual",
      timeout: 30,
      cron_mode: "deny",
      unattended_mode: "deny",
      single_query_mode: "deny",
      deny: ["*"],
    },
    memory: { memory_enabled: false, user_profile_enabled: false },
  };
}

export function jobProfile(o: JobProfileOptions): Config {
  const base = lockedDown([...BUILTIN_TOOLSETS, "pipeline", "playwright"]);
  return {
    model: { provider: "lisa", default: o.model },
    providers: {
      lisa: {
        base_url: o.modelUrl,
        api_mode: "chat_completions",
        default_model: o.model,
        // Hermes passes an MCP screenshot on as an image only to a model declared to see (else
        // as a file path, which this profile cannot open). The LISA proxy makes it visible.
        models: { [o.model]: { supports_vision: true }, [o.visionModel]: { supports_vision: true } },
        request_timeout_seconds: 300,
        stale_timeout_seconds: 300,
      },
    },
    fallback_providers: [{ provider: "lisa", model: o.visionModel }],
    ...base,
    // The most Hermes passes on whole; a longer answer goes to a file this profile cannot read.
    tool_budget: { mcp_result_size_chars: MCP_RESULT_CHARS },
    mcp_servers: {
      pipeline: pipelineServer(o.pipeline),
      playwright: {
        url: o.playwrightUrl,
        timeout: 120,
        tools: { exclude: [...PLAYWRIGHT_EXCLUDED] },
      },
    },
    delegation: {
      max_concurrent_children: 8,
      // Hermes stops a child after max_iterations tool calls (default 250). The browser agent applies to every job in one go, so a night needs far more.
      max_iterations: 1000,
      oneshot_max_children: 20,
      max_spawn_depth: 1,
      orchestrator_enabled: false,
      subagent_auto_approve: true,
      inherit_mcp_toolsets: true,
    },
    skills: { creation_nudge_interval: 0, external_dirs: o.skillDirs },
  };
}

/**
 * The environment variables the profile's `${NAME}` references name: Hermes 0.23.1 resolves
 * them from the profile's own `.env`, so the installer writes those, from its environment.
 */
export function referencedVariables(config: Config): string[] {
  const names = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === "string") for (const m of value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) names.add(m[1] as string);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(config["mcp_servers"]);
  return [...names].sort();
}

function pipelineServer(p: PipelineServer): Config {
  if (p.transport === "http") {
    return { url: p.url, headers: { Authorization: `Bearer \${${p.tokenEnv}}` }, timeout: PIPELINE_TIMEOUT, tools: { exclude: [...PIPELINE_EXCLUDED] } };
  }
  // A stdio server gets only the variables listed here (and Hermes's safe defaults). Each is a
  // reference Hermes resolves from its own environment, so no value is written to the file.
  return {
    command: p.command,
    args: p.args,
    env: Object.fromEntries(p.env.map((name) => [name, `\${${name}}`])),
    timeout: PIPELINE_TIMEOUT,
    tools: { exclude: [...PIPELINE_EXCLUDED] },
  };
}

/**
 * Why a job profile must not be written: Playwright not behind the proxy (over HTTP: not the
 * proxy on the pipeline's host), the model not the pipeline's LISA proxy, the pipeline
 * called without its token, or a host-acting toolset left on.
 */
export function checkJobProfile(config: Config, expect: { browserProxy: string; browserUpstream: string | undefined }): string[] {
  const problems: string[] = [];
  const servers = (config["mcp_servers"] ?? {}) as Record<string, Config>;
  const names = Object.keys(servers).sort();
  if (names.join(",") !== "pipeline,playwright") problems.push(`MCP servers must be pipeline and playwright only, not ${names.join(", ")}`);
  const url = parseUrl(servers["playwright"]?.["url"]);
  if (!url) {
    problems.push("Playwright MCP has no valid URL");
  } else {
    if (url.host !== expect.browserProxy) {
      problems.push(`Playwright MCP must be the pipeline's browser proxy (${expect.browserProxy}), not ${url.host}`);
    }
    const upstream = parseUrl(expect.browserUpstream);
    if (upstream && url.host === upstream.host) {
      problems.push(`Playwright MCP points at Playwright itself (${url.host}), past the browser proxy`);
    }
  }
  // Over HTTP the browser proxy and the LISA proxy live in the pipeline process, on its host,
  // and every pipeline call carries the token.
  const pipeline = servers["pipeline"];
  const pipelineUrl = parseUrl(pipeline?.["url"]);
  if (pipeline && "url" in pipeline) {
    if (!pipelineUrl) {
      problems.push("the pipeline server has no valid URL");
    } else {
      if (url && url.hostname !== pipelineUrl.hostname) {
        problems.push(`Playwright MCP must be the browser proxy on the pipeline's host (${pipelineUrl.hostname}), not ${url.hostname}`);
      }
      const provider = ((config["providers"] as Record<string, Config> | undefined)?.["lisa"] ?? {}) as Config;
      const model = parseUrl(provider["base_url"]);
      if (!model || model.hostname !== pipelineUrl.hostname) {
        problems.push(`the model must be the LISA proxy on the pipeline's host (${pipelineUrl.hostname}), not ${model?.host ?? "nothing"}`);
      }
    }
    const auth = ((pipeline["headers"] ?? {}) as Record<string, unknown>)["Authorization"];
    if (typeof auth !== "string" || !/^Bearer \$\{[A-Z_][A-Z0-9_]*\}$/.test(auth)) {
      problems.push("the pipeline server must be called with the bearer token, as a ${NAME} reference");
    }
  }
  const disabled = ((config["agent"] as Config | undefined)?.["disabled_toolsets"] ?? []) as string[];
  for (const name of DISABLED_TOOLSETS) if (!disabled.includes(name)) problems.push(`toolset ${name} is not disabled`);
  return problems;
}

function parseUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}
