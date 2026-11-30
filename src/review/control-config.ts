// What the dashboard's run control and settings views share: the paths they read, and which agent is chosen.

import type { Settings } from "../settings/store.ts";
import type { System } from "../cli/system.ts";
import { AGENT_INFO, isAgentKind, type AgentKind } from "./agents.ts";

export interface ControlConfig {
  /** Every setting the dashboard shows and saves. */
  settings: Settings;
  /** The process environment, for what is not a setting (the board sessions file, the pipeline's address). */
  env: Record<string, string | undefined>;
  /** Where the schedule's launchd job lives (~/Library/LaunchAgents). */
  launchAgents: string;
  /** The Keychain and the network for the model and mailbox checks; the real Mac unless a test passes one. */
  system?: System;
  /** Runs scripts/otium.sh with these arguments and waits; the seam tests replace. */
  launcher: (args: string[]) => Promise<{ status: number; output: string }>;
}

export type RunMode = "dry" | "live";

/** The agent a start from the dashboard runs in. */
export interface ChosenAgent {
  kind: AgentKind;
  label: string;
}

/** The agent settings: what was saved, else the environment variable of that name, else Hermes with the agent's own model. */
export function chosenAgent(settings: Settings, env: Record<string, string | undefined>): { kind: AgentKind; command: string; model: string; effort: string } {
  const pick = (key: string, name: string): string => (settings.isSet(key) ? String(settings.get(key)) : env[name] || String(settings.get(key)));
  const kind = pick("agent.kind", "AUTOPILOT_AGENT");
  return { kind: isAgentKind(kind) ? kind : "hermes", command: pick("agent.command", "AUTOPILOT_AGENT_COMMAND"), model: pick("agent.model", "AUTOPILOT_AGENT_MODEL"), effort: pick("agent.effort", "AUTOPILOT_AGENT_EFFORT") };
}

export function chosen(cfg: ControlConfig): ChosenAgent {
  const kind = chosenAgent(cfg.settings, cfg.env).kind;
  return { kind, label: AGENT_INFO[kind].label };
}

export function defined(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== ""));
}

/** The environment the services would run with: the process environment, under every setting that was saved. */
export function settingsEnv(cfg: ControlConfig): Record<string, string> {
  return { ...defined(cfg.env), ...cfg.settings.env() };
}
