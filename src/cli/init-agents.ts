// The init step "agents" (issue #109, section 5): which agent runs the nights, and which of
// the user's agents get Job Autopilot. Hermes is recommended for nights nobody watches, since
// it runs unattended on any model endpoint; Claude Code and Codex can be started headless by
// the dashboard; any other agent (Antigravity, OpenCode, Cursor...) is used attended: the
// user opens it, asks it to start tonight's run, and it drives the same tools. Installing
// goes through each agent's own commands (src/agents/install.ts); nothing here edits an
// agent's config. The free check of the result is `doctor`'s Agent section (the finish step).

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { detectAgents, type DetectedKind } from "../agents/detect.ts";
import { installAntigravity, installClaude, installCodex, installOpenCode, type InstallResult, type Scope } from "../agents/install.ts";
import { MODEL_OPTIONS, modelProblem, type ModelAgent } from "../agents/models.ts";
import { realPlatform, type Platform } from "../agents/platform.ts";
import { AGENT_INFO } from "../review/agents.ts";
import { DEFAULT_BROWSER, DEFAULT_PIPELINE } from "./agent-check.ts";
import type { Context } from "./context.ts";
import type { Choice, Prompter } from "./prompter.ts";

export interface AgentsStepEnv {
  ctx: Context;
  p: Prompter;
  processEnv: Record<string, string | undefined>;
  /** Saves settings to autopilot.env (null removes a key). */
  save(values: Record<string, string | null>): void;
}

type Night = "hermes" | "claude" | "codex" | "own";

const INSTALLABLE: DetectedKind[] = ["claude", "codex", "antigravity", "opencode"];
const SCOPES: Record<string, Scope[]> = { claude: ["user", "project"], codex: ["user", "project"], opencode: ["user", "project"], antigravity: ["user"] };

export function platformOf(ctx: Context, processEnv: Record<string, string | undefined>): Platform {
  const real = realPlatform(processEnv, ctx.system.home);
  return { ...real, exists: ctx.system.exists };
}

export async function stepAgents(w: AgentsStepEnv): Promise<void> {
  const { ctx, p } = w;
  const platform = platformOf(ctx, w.processEnv);
  const found = new Map(detectAgents(platform).map((r) => [r.kind, r]));
  const installed = (kind: DetectedKind): boolean => found.get(kind)?.installed != null || ctx.system.which(AGENT_INFO_COMMAND[kind]) !== null;

  p.note(
    [...found.values()]
      .map((r) => `${r.label}: ${installed(r.kind) ? "installed" : "not found"}${r.connected.pipeline ? ", Job Autopilot connected" : ""}${r.login === "present" ? ", signed in" : r.login === "absent" ? ", not signed in" : ""}`)
      .join("\n"),
    "Your agents",
  );

  // 1. The agent that runs the nights.
  const current = w.ctx.env["AUTOPILOT_AGENT"] ?? "hermes";
  const night = await p.select<Night>({
    message: "Which agent runs your nights?",
    initial: current === "claude" || current === "codex" ? current : "hermes",
    options: [
      { value: "hermes", label: "Hermes (recommended)", hint: "runs unattended on any model endpoint; no subscription limit" },
      { value: "claude", label: "Claude Code", hint: `${installed("claude") ? "the dashboard starts it headless" : "not installed"}; uses your Claude Agent SDK credit` },
      { value: "codex", label: "Codex", hint: `${installed("codex") ? "the dashboard starts it headless" : "not installed"}; uses your OpenAI account` },
      { value: "own", label: "My own agent, attended", hint: "I open it and ask it to start the run (Antigravity, OpenCode, Cursor, ...)" },
    ],
  });
  if (night === "hermes") w.save({ AUTOPILOT_AGENT: null });
  else if (night !== "own") w.save({ AUTOPILOT_AGENT: night });
  if (night === "hermes" && !installed("hermes")) p.log("warn", "Hermes is not installed: the Tools step offers its installer (`job-autopilot init tools`).");
  if ((night === "claude" || night === "codex") && !installed(night)) p.log("warn", `${AGENT_INFO[night].label} is not installed yet; install it before the first run.`);

  // The night agent's model and effort (flags on each start; the agent's own defaults stay).
  if (night === "claude" || night === "codex") await askModel(w, night);

  // 2. Which agents get Job Autopilot.
  const candidates = INSTALLABLE.filter(installed);
  if (candidates.length === 0) {
    p.log("info", "No Claude Code, Codex, Antigravity CLI or OpenCode found, so there is nothing to install into. Connect an agent by hand with the commands in Settings > Agent.");
  } else {
    const options: Choice<DetectedKind>[] = candidates.map((k) => ({
      value: k,
      label: found.get(k)?.label ?? k,
      ...(found.get(k)?.connected.pipeline ? { hint: "already connected" } : {}),
    }));
    const initial = candidates.filter((k) => k === night);
    const chosen = await p.multiselect<DetectedKind>({ message: "Which of your agents should get Job Autopilot?", options, initial });
    for (const kind of chosen) await installInto(w, kind);
  }

  // 3. Using it from the agent itself.
  p.note(
    [
      "Start a night from any agent that has Job Autopilot, with your own model and settings:",
      "  1. start the services:  job-autopilot start",
      "  2. open the agent and say: \"Start tonight's dry run with Job Autopilot.\"",
      "     It reads how from the pipeline's own instructions (the get_runbook tool).",
      "  3. watch it in the dashboard (job-autopilot open); decide there or in the agent.",
      "The agent asks before using its own tools as it normally does; only an unattended",
      "start needs Hermes, Claude Code or Codex. Details: docs/setup/own-agent.md",
    ].join("\n"),
    "Using your own agent",
  );
}

async function askModel(w: AgentsStepEnv, kind: ModelAgent): Promise<void> {
  const { ctx, p } = w;
  const name = AGENT_INFO[kind].label;
  const options = MODEL_OPTIONS[kind];
  const nowModel = ctx.env["AUTOPILOT_AGENT_MODEL"] ?? "";
  const nowEffort = ctx.env["AUTOPILOT_AGENT_EFFORT"] ?? "";
  let model = "";
  if (options.models.length > 0) {
    const pick = await p.select<string>({
      message: `Model for ${name}`,
      initial: options.models.includes(nowModel) ? nowModel : nowModel ? "other" : "",
      options: [{ value: "", label: "Its own default", hint: "the model you set in the agent" }, ...options.models.map((m) => ({ value: m, label: m })), { value: "other", label: "Another model id" }],
    });
    model = pick === "other" ? await p.text({ message: `Model id for ${name}`, initial: nowModel || undefined, validate: (v) => modelProblem(kind, v, "") ?? undefined }) : pick;
  } else {
    model = await p.text({ message: `Model for ${name} (empty: its own default)`, initial: nowModel || undefined, optional: true, validate: (v) => (v ? modelProblem(kind, v, "") ?? undefined : undefined) });
  }
  const effort = await p.select<string>({
    message: `Reasoning effort for ${name}`,
    initial: options.efforts.includes(nowEffort) ? nowEffort : "",
    options: [{ value: "", label: "Its own default" }, ...options.efforts.map((e) => ({ value: e, label: e }))],
  });
  w.save({ AUTOPILOT_AGENT_MODEL: model.trim() || null, AUTOPILOT_AGENT_EFFORT: effort || null });
  if (effort === "max" || effort === "xhigh") p.log("info", "A high effort thinks longer: a night uses more of your quota.");
}

const AGENT_INFO_COMMAND: Record<DetectedKind, string> = { hermes: "hermes", claude: "claude", codex: "codex", antigravity: "agy", opencode: "opencode" };

async function installInto(w: AgentsStepEnv, kind: DetectedKind): Promise<void> {
  const { ctx, p } = w;
  const label = AGENT_INFO_COMMAND[kind];
  let scope: Scope = "user";
  let project: string | undefined;
  const scopes = SCOPES[kind] ?? ["user"];
  if (scopes.length > 1) {
    const where = await p.select<"user" | "project" | "skip">({
      message: `Where should ${displayName(kind)} get it?`,
      options: [
        { value: "user", label: "All my projects", hint: "user scope" },
        { value: "project", label: "One folder" },
        { value: "skip", label: "Skip" },
      ],
    });
    if (where === "skip") return;
    scope = where;
    if (where === "project") project = await p.text({ message: `Project folder for ${displayName(kind)}`, placeholder: "~/Code/my-project" });
  }
  const work = join(ctx.root, "runs", "services", "agent-install", kind);
  const options = { version: version(ctx), pipelineUrl: ctx.env["AUTOPILOT_PIPELINE_MCP_URL"] ?? DEFAULT_PIPELINE, browserUrl: ctx.env["PLAYWRIGHT_MCP_URL"] ?? DEFAULT_BROWSER };
  const base = { command: ctx.env["AUTOPILOT_AGENT_COMMAND"] && kind === "claude" ? ctx.env["AUTOPILOT_AGENT_COMMAND"] : label, scope, ...(project ? { project } : {}), work, home: ctx.system.home, run: ctx.system.run, options };
  const result: InstallResult = await p.spin(`Installing into ${displayName(kind)}`, () => run(ctx, kind, base), (r) => (r.ok ? `${displayName(kind)} has Job Autopilot.` : `${displayName(kind)}: ${r.error}`));
  for (const step of result.steps) p.log("info", `$ ${step}`);
  for (const line of result.todo) p.log("info", line);
}

async function run(ctx: Context, kind: DetectedKind, base: Parameters<typeof installClaude>[0]): Promise<InstallResult> {
  if (kind === "claude") return installClaude(base);
  if (kind === "codex") return installCodex(base);
  if (kind === "opencode") return installOpenCode(base);
  const token = await pipelineToken(ctx);
  if (!token) return { ok: false, steps: [], todo: [], error: "the pipeline's token is not there yet: run `job-autopilot start` (or install the on-demand start), then `job-autopilot init agents`" };
  return installAntigravity({ ...base, token });
}

/** The on-demand stack's kept token; read only to hand to agy's plugin, never printed. */
async function pipelineToken(ctx: Context): Promise<string | null> {
  const file = ctx.env["AUTOPILOT_PIPELINE_TOKEN_FILE"] ?? join(ctx.root, "runs", "services", "pipeline.token");
  if (!ctx.system.exists(file)) return null;
  const r = await ctx.system.run("cat", [file]);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

function version(ctx: Context): string {
  try {
    return (JSON.parse(readFileSync(join(ctx.root, "package.json"), "utf8")) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function displayName(kind: DetectedKind): string {
  return kind === "antigravity" ? "Antigravity CLI" : kind === "claude" ? "Claude Code" : kind === "codex" ? "Codex" : kind === "opencode" ? "OpenCode" : kind;
}
