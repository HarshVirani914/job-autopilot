// Model token use and the agents that worked on a run. RunStore delegates here.

import { type RunUsage, type RunAgent } from "./types.ts";
import type { StoreCore } from "./core.ts";
import type { RunLookup } from "./run-lookup.ts";

/** Model token use and the agents that called tools in a run. */
export class UsageStore {
  readonly core: StoreCore;
  readonly lookup: RunLookup;

  constructor(core: StoreCore, lookup: RunLookup) {
    this.core = core;
    this.lookup = lookup;
  }

  /** Adds one model call's token use to the open run (the model proxy counts them). */
  addUsage(u: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  }): void {
    const run = this.lookup.latest();
    if (!run || run.status === "finished") return;
    this.core.db
      .prepare(
        `INSERT INTO run_usage (run_id, calls, prompt_tokens, completion_tokens, total_tokens) VALUES (?, 1, ?, ?, ?)
         ON CONFLICT (run_id) DO UPDATE SET calls = calls + 1, prompt_tokens = prompt_tokens + excluded.prompt_tokens,
           completion_tokens = completion_tokens + excluded.completion_tokens, total_tokens = total_tokens + excluded.total_tokens`,
      )
      .run(run.id, u.promptTokens, u.completionTokens, u.totalTokens);
  }

  /**
   * Notes one pipeline tool call by the agent `name` (the MCP client's own name: hermes,
   * claude-code, antigravity and so on) on the latest run, so the dashboard can say which
   * agent drives a night and whether it is still at work, whatever harness it is.
   */
  noteAgent(name: string): void {
    const run = this.lookup.latest();
    if (!run) return;
    const at = this.core.timestamp();
    this.core.db
      .prepare(
        `INSERT INTO run_agents (run_id, name, first_seen, last_seen, calls) VALUES (?, ?, ?, ?, 1)
         ON CONFLICT (run_id, name) DO UPDATE SET last_seen = excluded.last_seen, calls = calls + 1`,
      )
      .run(run.id, name, at, at);
  }

  /** The agents that called the pipeline's tools in a run, the one heard from last first. */
  agents(runId: string): RunAgent[] {
    const rows = this.core.db
      .prepare(
        "SELECT * FROM run_agents WHERE run_id = ? ORDER BY last_seen DESC",
      )
      .all(runId) as {
      name: string;
      first_seen: string;
      last_seen: string;
      calls: number;
    }[];
    return rows.map((r) => ({
      name: r.name,
      firstSeen: r.first_seen,
      lastSeen: r.last_seen,
      calls: r.calls,
    }));
  }

  ofRun(runId: string): RunUsage {
    const row = this.core.db
      .prepare("SELECT * FROM run_usage WHERE run_id = ?")
      .get(runId) as
      | {
          calls: number;
          prompt_tokens: number;
          completion_tokens: number;
          total_tokens: number;
        }
      | undefined;
    return {
      calls: row?.calls ?? 0,
      promptTokens: row?.prompt_tokens ?? 0,
      completionTokens: row?.completion_tokens ?? 0,
      totalTokens: row?.total_tokens ?? 0,
    };
  }
}