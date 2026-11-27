// The free check of `job-autopilot init` and `doctor` (issue #110, section 7): is the chosen
// agent wired to the stack, without asking it anything. It calls no model and uses no
// tokens: it asks the pipeline and the browser proxy whether they answer, asks the agent's
// own CLI to list its MCP servers and skills, looks the model up in the endpoint's list, and
// reads the maintainers' verified list. The only commands it runs are `mcp list` and
// `skills list`; test/agent-check.test.ts fails the run of any other (a stub agent that
// fails on a prompt).

import { join } from "node:path";

import { AGENT_INFO, isAgentKind, PIPELINE_SERVER, type AgentKind } from "../review/agents.ts";
import { readVerified, verifiedFor } from "../acceptance/verified.ts";
import type { Check } from "./checks.ts";
import type { Context } from "./context.ts";
import { contextWarning, isLocalEndpoint, listModels, localContext } from "./probes.ts";
import { SERVICES } from "./system.ts";

const S = "Agent";
const TIMEOUT_MS = 8_000;

/** The pipeline and the browser proxy as the launcher starts them (scripts/autopilot.sh). */
export const DEFAULT_PIPELINE = "http://127.0.0.1:8930/mcp";
export const DEFAULT_BROWSER = "http://127.0.0.1:8932/mcp";

/** Hermes's profile names its servers `pipeline` and `playwright` (src/hermes/profile.ts). */
const HERMES_SERVERS = ["pipeline", "playwright"] as const;
const HERMES_PROFILE = "job-autopilot";
const HERMES_SKILL = "job-autopilot-run";

/** The agent the dashboard starts nights in (AUTOPILOT_AGENT), Hermes unless set. */
export function chosenAgent(ctx: Context): { kind: AgentKind; command: string } {
  const kind = ctx.env["AUTOPILOT_AGENT"] ?? "hermes";
  const agent = isAgentKind(kind) ? kind : "hermes";
  return { kind: agent, command: ctx.env["AUTOPILOT_AGENT_COMMAND"] || AGENT_INFO[agent].command };
}

export async function agentChecks(ctx: Context, options: { online: boolean }): Promise<Check[]> {
  const out: Check[] = [];
  const add = (c: Omit<Check, "section">): void => void out.push({ section: S, ...c });
  const { kind, command } = chosenAgent(ctx);
  const label = AGENT_INFO[kind].label;

  // The agent's program.
  const installed = ctx.system.which(command) !== null;
  add(installed ? { label, status: "ok", detail: `${command} found` } : { label, status: "fail", detail: `${command} is not on PATH`, fix: kind === "hermes" ? "see docs/setup/prerequisites.md" : `install ${label}, or set AUTOPILOT_AGENT_COMMAND` });

  // The stack answers, and the token is accepted.
  const pipelineUrl = ctx.env["AUTOPILOT_PIPELINE_MCP_URL"] ?? DEFAULT_PIPELINE;
  const browserUrl = ctx.env["PLAYWRIGHT_MCP_URL"] ?? DEFAULT_BROWSER;
  add(await pipelineAnswers(ctx, pipelineUrl));
  add(await browserAnswers(ctx, browserUrl));

  // The agent's MCP servers and skill, from its own CLI.
  if (installed) {
    if (kind === "hermes") add(await hermesServers(ctx, command));
    else add(await otherServers(ctx, kind, command));
    add(kind === "hermes" ? await hermesSkill(ctx, command) : { label: "Runbook", status: "ok", detail: "the agent reads it from the pipeline's get_runbook tool at each start" });
  }

  // The model: a known name for the endpoint, or the agent's own.
  add(options.online ? await modelKnown(ctx, kind) : { label: "Model", status: "ok", detail: "not looked up offline" });

  // The verified list.
  add(verifiedNote(ctx, kind));
  return out;
}

type Line = Omit<Check, "section">;

async function pipelineAnswers(ctx: Context, url: string): Promise<Line> {
  const label = "Pipeline";
  const token = await pipelineToken(ctx);
  try {
    const res = await ctx.system.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "job-autopilot-doctor", version: "0" } } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.body?.cancel();
    if (res.status === 401 || res.status === 403) {
      return token
        ? { label, status: "fail", detail: `${url} refused the token (HTTP ${res.status})`, fix: "scripts/autopilot.sh down, then up; an agent that kept its own copy of the token needs restarting too" }
        : { label, status: "ok", detail: `${url} answers (it asks for the token, which is not readable here)` };
    }
    if (!res.ok) return { label, status: "fail", detail: `${url} answered HTTP ${res.status}`, fix: "scripts/autopilot.sh up" };
    return { label, status: "ok", detail: token ? `${url} answers, token accepted` : `${url} answers` };
  } catch {
    return { label, status: "warn", detail: `${url} does not answer: the stack is not running`, fix: "scripts/autopilot.sh up (the on-demand start wakes it on the first connection)" };
  }
}

/** The token the stack keeps for the agent: the on-demand file, else the environment's. Never printed. */
async function pipelineToken(ctx: Context): Promise<string | null> {
  const file = ctx.env["AUTOPILOT_PIPELINE_TOKEN_FILE"] ?? join(ctx.root, "runs", "services", "pipeline.token");
  if (ctx.system.exists(file)) {
    const read = await ctx.system.run("cat", [file]);
    if (read.code === 0 && read.stdout.trim()) return read.stdout.trim();
  }
  return ctx.env["AUTOPILOT_PIPELINE_TOKEN"] || null;
}

async function browserAnswers(ctx: Context, url: string): Promise<Line> {
  const label = "Browser proxy";
  try {
    const res = await ctx.system.fetch(url, { method: "GET", headers: { accept: "text/event-stream" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    await res.body?.cancel();
    return { label, status: "ok", detail: `${url} answers` };
  } catch {
    return { label, status: "warn", detail: `${url} does not answer: the stack is not running`, fix: "scripts/autopilot.sh up" };
  }
}

async function hermesServers(ctx: Context, command: string): Promise<Line> {
  const label = "MCP servers";
  const r = await ctx.system.run(command, ["-p", HERMES_PROFILE, "mcp", "list"]);
  if (r.code !== 0) return { label, status: "fail", detail: `${command} mcp list failed`, fix: "scripts/autopilot.sh up writes the job-autopilot profile" };
  const missing: string[] = [];
  const off: string[] = [];
  for (const name of HERMES_SERVERS) {
    const row = r.stdout.split("\n").find((l) => l.trim().startsWith(`${name} `));
    if (!row) missing.push(name);
    else if (!/enabled|connected/i.test(row)) off.push(name);
  }
  if (missing.length > 0) return { label, status: "fail", detail: `Hermes's job-autopilot profile lacks ${missing.join(", ")}`, fix: "scripts/autopilot.sh up writes the profile" };
  if (off.length > 0) return { label, status: "fail", detail: `${off.join(", ")} not enabled in Hermes's job-autopilot profile`, fix: `hermes -p ${HERMES_PROFILE} mcp configure` };
  return { label, status: "ok", detail: `${HERMES_SERVERS.join(" and ")} enabled in the job-autopilot profile` };
}

/** Claude Code, Antigravity CLI and Codex are given the servers at each start from the dashboard; if the user also connected them by hand, they must be healthy. */
async function otherServers(ctx: Context, kind: AgentKind, command: string): Promise<Line> {
  const label = "MCP servers";
  const r = await ctx.system.run(command, ["mcp", "list"]);
  const row = r.code === 0 ? r.stdout.split("\n").find((l) => l.includes(PIPELINE_SERVER)) : undefined;
  if (row === undefined) return { label, status: "ok", detail: `${AGENT_INFO[kind].label} gets the pipeline and the browser proxy at each start from the dashboard` };
  return /connected|✓|✔|ready|enabled/i.test(row) && !/fail|✗|✘|error|needs auth/i.test(row)
    ? { label, status: "ok", detail: `${PIPELINE_SERVER} is connected in ${AGENT_INFO[kind].label}` }
    : { label, status: "fail", detail: `${PIPELINE_SERVER} is listed in ${AGENT_INFO[kind].label} but not connected`, fix: `${command} mcp list` };
}

async function hermesSkill(ctx: Context, command: string): Promise<Line> {
  const label = "Skill";
  const r = await ctx.system.run(command, ["-p", HERMES_PROFILE, "skills", "list"]);
  const row = r.code === 0 ? r.stdout.split("\n").find((l) => l.includes(HERMES_SKILL)) : undefined;
  if (row === undefined) return { label, status: "fail", detail: `${HERMES_SKILL} is not in Hermes's job-autopilot profile`, fix: "scripts/autopilot.sh up installs it" };
  return /enabled/i.test(row) ? { label, status: "ok", detail: `${HERMES_SKILL} enabled` } : { label, status: "fail", detail: `${HERMES_SKILL} is installed but disabled`, fix: `hermes -p ${HERMES_PROFILE} skills config` };
}

/** The model name must be one the endpoint lists (Hermes on LISA); the other agents choose their own. */
async function modelKnown(ctx: Context, kind: AgentKind): Promise<Line> {
  const label = "Model";
  if (kind !== "hermes") return { label, status: "ok", detail: `${AGENT_INFO[kind].label} uses the model of your own account` };
  const models = (ctx.env["AUTOPILOT_LISA_MODELS"] ?? "").split(",").map((m) => m.trim()).filter(Boolean);
  const api = ctx.env["AUTOPILOT_LISA_API"];
  if (models.length === 0 || !api) return { label, status: "warn", detail: "no model is set", fix: "job-autopilot init" };
  const key = (await ctx.system.keychain.get(SERVICES.lisa)) ?? (isLocalEndpoint(api) ? "local" : null);
  if (!key) return { label, status: "warn", detail: `${SERVICES.lisa} is not in the Keychain, so the model list cannot be read`, fix: "job-autopilot init" };
  const listed = await listModels(ctx.system.fetch, api, key);
  if (!listed.ok) return { label, status: "warn", detail: listed.error };
  const unknown = models.filter((m) => !listed.models.includes(m));
  if (unknown.length > 0) return { label, status: "warn", detail: `the endpoint does not list ${unknown.join(", ")}` };
  if (isLocalEndpoint(api)) {
    const warning = contextWarning(await localContext(ctx.system.fetch, api, models[0]!), models[0]!);
    if (warning) return { label, status: "warn", detail: warning };
  }
  return { label, status: "ok", detail: `${models[0]} is listed by the endpoint` };
}

function verifiedNote(ctx: Context, kind: AgentKind): Line {
  const label = "Verified";
  const model = kind === "hermes" ? (ctx.env["AUTOPILOT_LISA_MODELS"] ?? "").split(",")[0]?.trim() || null : (ctx.env["AUTOPILOT_AGENT_MODEL"] ?? null);
  const entry = verifiedFor(readVerified(join(ctx.root, "verified.json")), kind, model);
  const what = `${AGENT_INFO[kind].label}${model ? ` with ${model}` : ""}`;
  return entry
    ? { label, status: "ok", detail: `${what} passed the acceptance run on ${entry.date}${entry.agentVersion ? ` (${entry.agentVersion})` : ""}` }
    : { label, status: "ok", detail: `${what} has not been through the acceptance run yet: it may work, nobody has proven it (job-autopilot acceptance)` };
}
