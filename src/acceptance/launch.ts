// Starts the acceptance run in the agent the user chose, with the same launch code a night
// from the dashboard uses (src/review/agents.ts), so "this agent with this model runs a
// night" is what gets checked, not a launch of the acceptance run's own.
// Usage, exit codes and environment: see docs/reference.md.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { hasModelChoice, modelProblem } from "../agents/models.ts";
import { AGENT_INFO, AGENT_KINDS, agentLaunch, AgentSetupError, isAgentKind, type AgentLaunch } from "../review/agents.ts";

const SKILL = new URL("../../hermes/skills/otium-core/SKILL.md", import.meta.url).pathname;

/** Agents the acceptance run can check: the four the dashboard knows, and OpenCode (attended only). */
export const ACCEPTANCE_AGENTS = [...AGENT_KINDS, "opencode"] as const;
export type AcceptanceAgent = (typeof ACCEPTANCE_AGENTS)[number];

/** The agent, model and effort to check, with the folder, first message and environment to launch it in. */
export interface LaunchChoice {
  agent: string;
  model?: string;
  effort?: string;
  dir: string;
  message: string;
  env: Record<string, string | undefined>;
  repo: string;
  hermesProfile: string;
}

/** The result of planning a launch: run it, leave it to the user (attended), or refuse with a reason. */
export type LaunchPlan =
  | { mode: "run"; launch: AgentLaunch }
  | { mode: "attended"; why: string }
  | { mode: "refused"; why: string };

/** What the choice turns into: a command to run, a night the user starts themselves, or a refusal. */
export function planLaunch(c: LaunchChoice): LaunchPlan {
  if (!(ACCEPTANCE_AGENTS as readonly string[]).includes(c.agent)) {
    return { mode: "refused", why: `Unknown agent "${c.agent}". Use one of: ${ACCEPTANCE_AGENTS.join(", ")}.` };
  }
  const model = c.model ?? "";
  const effort = c.effort ?? "";
  if (c.agent === "hermes" && (model || effort)) {
    return { mode: "refused", why: "Hermes takes its model from the model configuration (AUTOPILOT_MODEL_MODELS), not from --model or --effort." };
  }
  if (c.agent === "antigravity" || c.agent === "opencode") {
    const label = c.agent === "antigravity" ? AGENT_INFO.antigravity.label : "OpenCode";
    return {
      mode: "attended",
      why: `${label} cannot be started unattended from here (it would have to approve every tool without asking). Start the night in ${label} yourself, with the Otium plugin installed: it is the same night, with your approvals.`,
    };
  }
  if (!isAgentKind(c.agent)) return { mode: "refused", why: `Unknown agent "${c.agent}".` };
  if (hasModelChoice(c.agent)) {
    const problem = modelProblem(c.agent, model, effort);
    if (problem) return { mode: "refused", why: problem };
  } else if (model || effort) {
    return { mode: "refused", why: `${AGENT_INFO[c.agent].label} has no model or effort choice here.` };
  }
  const pipelineUrl = c.env["AUTOPILOT_PIPELINE_MCP_URL"];
  const browserUrl = c.env["PLAYWRIGHT_MCP_URL"];
  const token = c.env["AUTOPILOT_PIPELINE_TOKEN"];
  const connection = pipelineUrl && browserUrl && token ? { pipelineUrl, browserUrl, token } : null;
  try {
    const launch = agentLaunch(
      // The core hands out no runbook: the skill Hermes would load is given as the instructions.
      { kind: c.agent, command: c.env["AUTOPILOT_AGENT_COMMAND"] ?? "", hermesProfile: c.hermesProfile, repo: c.repo, dir: c.dir, connection, model, effort, runbook: readFileSync(SKILL, "utf8") },
      c.message,
    );
    return { mode: "run", launch };
  } catch (error) {
    if (error instanceof AgentSetupError) return { mode: "refused", why: error.message };
    throw error;
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { agent: { type: "string" }, model: { type: "string" }, effort: { type: "string" }, dir: { type: "string" }, message: { type: "string" }, profile: { type: "string" }, check: { type: "boolean" } },
  });
  // --check runs before the stack is up: it only asks whether the choice can run, so it gets stand-in
  // addresses and a scratch folder, and writes nothing real.
  const choiceEnv = values.check
    ? { ...process.env, AUTOPILOT_PIPELINE_MCP_URL: "http://127.0.0.1:1/mcp", PLAYWRIGHT_MCP_URL: "http://127.0.0.1:2/mcp", AUTOPILOT_PIPELINE_TOKEN: "check-only" }
    : process.env;
  const plan = planLaunch({
    agent: values.agent ?? "hermes",
    model: values.model,
    effort: values.effort,
    dir: values.check ? mkdtempSync(join(tmpdir(), "autopilot-launch-check-")) : (values.dir ?? "runs/acceptance/agent"),
    message: values.message ?? "Start a run now.",
    env: choiceEnv,
    repo: process.cwd(),
    hermesProfile: values.profile ?? "otium-acceptance",
  });
  if (plan.mode === "refused") {
    process.stderr.write(`${plan.why}\n`);
    process.exit(2);
  }
  if (plan.mode === "attended") {
    process.stdout.write(`${plan.why}\n`);
    process.exit(values.check ? 0 : 3);
  }
  if (values.check) process.exit(0);
  const { command, args, env, cwd } = plan.launch;
  const res = spawnSync(command, args, { cwd, env: { ...process.env, ...env }, stdio: "inherit" });
  if (res.error) {
    process.stderr.write(`Could not start ${command}: ${res.error.message}\n`);
    process.exit(2);
  }
  process.exit(res.status ?? 1);
}
