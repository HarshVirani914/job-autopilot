// What the dashboard's run control and settings views share: the paths they read, and which agent is chosen.

import { EnvFile } from "../cli/envfile.ts";
import type { System } from "../cli/system.ts";
import { AGENT_INFO, isAgentKind, type AgentKind } from "./agents.ts";

export interface ControlConfig {
  /** search.yml: titles and batch size. */
  searchPath: string;
  /** pipeline.yml: run window, caps, pacing, rounds. */
  pipelinePath: string;
  /** autopilot.env, read for the mail and model settings (the environment wins). */
  envFile: string;
  /** The environment the settings fall back to after autopilot.env. */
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

/** AUTOPILOT_AGENT and AUTOPILOT_AGENT_COMMAND: the environment wins over autopilot.env; Hermes unless set. */
export function chosenAgent(envFile: string, env: Record<string, string | undefined>): { kind: AgentKind; command: string; model: string; effort: string } {
  const file = new EnvFile(envFile).values();
  const pick = (key: string): string => env[key] || file[key] || "";
  const kind = pick("AUTOPILOT_AGENT") || "hermes";
  return { kind: isAgentKind(kind) ? kind : "hermes", command: pick("AUTOPILOT_AGENT_COMMAND"), model: pick("AUTOPILOT_AGENT_MODEL"), effort: pick("AUTOPILOT_AGENT_EFFORT") };
}

export function chosen(cfg: ControlConfig): ChosenAgent {
  const kind = chosenAgent(cfg.envFile, cfg.env).kind;
  return { kind, label: AGENT_INFO[kind].label };
}

export function defined(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== ""));
}
