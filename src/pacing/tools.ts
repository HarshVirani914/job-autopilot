// The site tools: use_site counts an action on a job board against its caps (over the last 24
// hours) and the pacing, report_site_warning stops a site for 24 hours, get_site_limits shows every
// site's budget. A run may start at any hour: nothing here depends on the time of day.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { PHASES } from "../pipeline/states.ts";
import { StateError, type RunStore } from "../pipeline/store.ts";
import {
  loadPipelineConfig,
  PipelineConfigError,
  SITE_ACTIONS,
  SITES,
  WARNING_KINDS,
  type PipelineConfig,
} from "./config.ts";
import { PacingError, type SiteLimits } from "./limits.ts";
import type { ConfigSource } from "../settings/source.ts";

export interface PacingOptions {
  /** The pipeline settings, or a pipeline.yml; read on every call. */
  configPath: ConfigSource;
  limits: SiteLimits;
  now: () => Date;
  /** runs/board-sessions.json: the login preflight's result; start_run stops the boards it says are signed out. */
  boardSessions?: string;
}

const budgetShape = z.object({ used: z.number().int(), cap: z.number().int().nullable(), remaining: z.number().int().nullable(), freeAt: z.string().nullable() });

const siteShape = z.object({
  site: z.enum(SITES),
  since: z.string(),
  views: budgetShape,
  searchViews: budgetShape,
  applications: budgetShape,
  stopped: z.object({ kind: z.enum(WARNING_KINDS), detail: z.string(), at: z.string() }).nullable(),
  nextAt: z.string().nullable(),
  lastAt: z.string().nullable(),
});

export function registerSiteTools(server: McpServer, store: RunStore, opts: PacingOptions): void {
  const config = (): PipelineConfig => loadPipelineConfig(opts.configPath);

  server.registerTool(
    "use_site",
    {
      title: "Use a job board",
      description:
        "Call before every page you open on LinkedIn, XING, StepStone or Indeed in the logged-in browser (action search for a search results page, action view for a job page; the browser proxy refuses to open a board page without the matching permit this gives, one page per call) and before an application there (action apply; ready_to_submit counts an application next_application handed out on a board itself, so do not call it for those); do the action only when this succeeds. It counts the action against the site's cap over the last 24 hours (the pipeline settings; by default LinkedIn 40 job-page views, 16 search pages and 5 Easy Apply applications, XING 5, StepStone and Indeed 10 applications each) and is refused once the cap is reached, while the site is stopped for 24 hours after a warning, or before the site's next allowed time (wait and call again): each counted action draws a random gap between pacing.min_gap_seconds and max_gap_seconds (default 20 to 60) before the next one. Needs a running run. Returns the site's budget for the last 24 hours and nextAt, the earliest time for its next action.",
      inputSchema: { site: z.enum(SITES), action: z.enum(SITE_ACTIONS) },
      outputSchema: { site: siteShape },
    },
    ({ site, action }) =>
      guarded(() => {
        store.lookup.runningIn(...PHASES);
        return result({ site: opts.limits.use(config(), site, action) });
      }),
  );

  server.registerTool(
    "report_site_warning",
    {
      title: "Report a site warning",
      description:
        "Report the first sign that a job board is watching: a warning, a security checkpoint, a verification prompt (CAPTCHA, code, unusual-activity notice) or a login wall (kind login: the session is logged out; never log in yourself). The site is stopped for 24 hours: use_site refuses it until then. Do not try to get past the prompt; leave the page and flag the job for the user. Works at any hour; the first report is kept while the stop holds (first false when the site was already stopped).",
      inputSchema: {
        site: z.enum(SITES),
        kind: z.enum(WARNING_KINDS),
        detail: z.string().min(1).describe("What the page showed, in a sentence."),
      },
      outputSchema: { site: siteShape, first: z.boolean() },
    },
    ({ site, kind, detail }) => guarded(() => result({ ...opts.limits.report(config(), site, kind, detail) })),
  );

  server.registerTool(
    "get_site_limits",
    {
      title: "Get site limits",
      description:
        "For each job board, the job-page views, search-page views and applications of the last 24 hours against the caps (freeAt: when a used-up cap has room again), whether it is stopped and why, and when pacing allows its next action.",
      outputSchema: { sites: z.array(siteShape) },
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(() => {
        const c = config();
        return result({ sites: SITES.map((s) => opts.limits.view(c, s)) });
      }),
  );
}

function result(structuredContent: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent };
}

function guarded(fn: () => CallToolResult): CallToolResult {
  try {
    return fn();
  } catch (error) {
    return refusal(error);
  }
}

function refusal(error: unknown): CallToolResult {
  if (error instanceof PacingError || error instanceof PipelineConfigError || error instanceof StateError) {
    return { content: [{ type: "text", text: error.message }], isError: true };
  }
  throw error;
}
