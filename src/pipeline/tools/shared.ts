// What every tool group shares: the refusal wrapper, the result envelope and the run output schema.

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { StateError } from "../store.ts";
import { LogisticsError } from "../../discovery/logistics.ts";
import { SearchConfigError } from "../../discovery/search.ts";
import { ProfileSkillsError } from "../../discovery/scoring.ts";
import { TrackerError } from "../../discovery/tracker.ts";
import { RegistryError } from "../../discovery/registry.ts";
import { FitError } from "../../tailoring/fit.ts";
import { ProvisionalError } from "../../tailoring/provisional.ts";
import { DocumentsError } from "../../documents/config.ts";
import { PHASES, RUN_STATUSES } from "../states.ts";

export const runShape = {
  id: z.string(),
  dryRun: z.boolean(),
  applyOnly: z.boolean(),
  phase: z.enum(PHASES),
  status: z.enum(RUN_STATUSES),
  startedAt: z.string(),
  updatedAt: z.string(),
  stopReason: z.string().nullable(),
};

export const runOutput = { run: z.object(runShape) };

export function result(structuredContent: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent,
  };
}

/** Turns a refused request into a tool error the agent can read; other errors propagate. */
export function guarded(fn: () => CallToolResult): CallToolResult {
  try {
    return fn();
  } catch (error) {
    return refusal(error);
  }
}

export async function guardedAsync(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (error) {
    return refusal(error);
  }
}

export function refusal(error: unknown): CallToolResult {
  if (
    error instanceof StateError ||
    error instanceof LogisticsError ||
    error instanceof SearchConfigError ||
    error instanceof ProfileSkillsError ||
    error instanceof TrackerError ||
    error instanceof RegistryError ||
    error instanceof FitError ||
    error instanceof ProvisionalError ||
    error instanceof DocumentsError
  ) {
    return { content: [{ type: "text", text: error.message }], isError: true };
  }
  throw error;
}
