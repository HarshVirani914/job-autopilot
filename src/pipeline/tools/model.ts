// The model status tool.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { guarded, result } from "./shared.ts";
import type { ToolDeps } from "./deps.ts";

/** Registers the model status tool. */
export function registerModelTools(server: McpServer, deps: ToolDeps): void {
  const { store, modelProxy } = deps;
  server.registerTool(
    "get_model_status",
    {
      title: "Model status",
      description:
        "Read the model controller: whether the model endpoint is up or down, the proxy URL the agent harness uses as its model provider, the parallelism limit (8 at the start of each run, halved when the median latency of recent calls passes 30 s or a call gets 429 or 5xx, one more after each 5 healthy calls) with the jobs drafting now, the warm-up request's result, and while the model endpoint is down the outage: how long, how many checks, the next check (30 s, then doubling up to 10 min) and the last error, and the model chains (models.text and models.vision: the chain, the active model calls go to now, and the models the endpoint said do not exist; a call skips those, and the warm-up at each run start tries the first again). An outage pauses the run however long it lasts, never stops it: the checks go on and the run goes on when the model endpoint answers. configured is false when the server has no model endpoint (AUTOPILOT_MODEL_API, or its older name AUTOPILOT_LISA_API).",
      outputSchema: {
        configured: z.boolean(),
        state: z.enum(["off", "unknown", "up", "down"]),
        proxyUrl: z.string().nullable(),
        parallelism: z.object({ limit: z.number().int(), max: z.number().int(), drafting: z.number().int() }),
        medianLatencySeconds: z.number().nullable(),
        samples: z.number().int(),
        warmUp: z
          .object({ state: z.enum(["pending", "ok", "failed"]), latencySeconds: z.number().nullable(), error: z.string().nullable() })
          .nullable(),
        outage: z
          .object({
            forSeconds: z.number(),
            checks: z.number().int(),
            nextCheckInSeconds: z.number().nullable(),
            lastError: z.string(),
          })
          .nullable(),
        calls: z.object({
          total: z.number().int(),
          ok: z.number().int(),
          busy: z.number().int(),
          rejected: z.number().int(),
          failed: z.number().int(),
          fallbacks: z.number().int(),
        }),
        models: z
          .object({
            text: z.object({ chain: z.array(z.string()), active: z.string().nullable(), missing: z.array(z.string()) }),
            vision: z.object({ chain: z.array(z.string()), active: z.string().nullable(), missing: z.array(z.string()) }),
          })
          .nullable(),
      },
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(() => {
        const run = store.latestRun();
        const drafting = run ? store.jobs.inRun(run.id).filter((j) => j.state === "drafting").length : 0;
        if (!modelProxy) {
          return result({
            configured: false,
            state: "off",
            proxyUrl: null,
            parallelism: { limit: 0, max: 0, drafting },
            medianLatencySeconds: null,
            samples: 0,
            warmUp: null,
            outage: null,
            calls: { total: 0, ok: 0, busy: 0, rejected: 0, failed: 0, fallbacks: 0 },
            models: null,
          });
        }
        const snapshot = modelProxy.controller.snapshot();
        return result({
          configured: true,
          ...snapshot,
          proxyUrl: modelProxy.proxy.url,
          parallelism: { ...snapshot.parallelism, drafting },
        });
      }),
  );
}