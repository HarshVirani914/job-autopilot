// The run window gate and the site tools (issue #18): use_site counts an action on a
// job board against the night's caps and pacing, report_site_warning stops a site for
// the night, get_site_limits shows the window and every site's budget.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { PHASES } from "../pipeline/states.ts";
import { StateError, type RunStore } from "../pipeline/store.ts";
import {
  formatMinutes,
  loadPipelineConfig,
  PipelineConfigError,
  SITE_ACTIONS,
  SITES,
  WARNING_KINDS,
  type PipelineConfig,
} from "./config.ts";
import { PacingError, type SiteLimits } from "./limits.ts";
import { windowAt, type WindowView } from "./window.ts";

/**
 * Tools that work at any hour: reading state, stopping a run, the registry upkeep, and
 * reporting a site warning. Every other tool is refused outside the run window, so a
 * tool added later is inside the window unless it is listed here.
 */
export const OUTSIDE_WINDOW_TOOLS: ReadonlySet<string> = new Set([
  "get_status",
  // How to run a night, for any agent harness: reading only.
  "get_runbook",
  "stop_run",
  "get_draft",
  "import_registry",
  "validate_registry",
  "get_registry",
  "get_site_limits",
  "report_site_warning",
  "get_model_status",
  // The pipelined run's progress and timings (issue #39): reading only.
  "get_discovery",
  "get_run_timings",
  "lookup_answer",
  "get_personal_field",
  "get_form_values",
  "get_application",
  "stage_documents",
  // Replies come days after a run: read in the morning, never competing with the night.
  "classify_replies",
  "get_replies",
  // File housekeeping: touches no site and no browser, and the user may call it in the morning.
  "run_retention",
  // The morning review (#25): The user asks the agent about last night by day; it only reads.
  "get_run_summary",
]);

export interface PacingOptions {
  /** pipeline.yml; read on every call, the spec's values when it does not exist. */
  configPath: string;
  limits: SiteLimits;
  now: () => Date;
  /** runs/board-sessions.json (AUTOPILOT_BOARD_SESSIONS): the login preflight's result; start_run stops the boards it says are signed out. */
  boardSessions?: string;
}

type Handler = (...args: unknown[]) => CallToolResult | Promise<CallToolResult>;

/**
 * Refuses every tool registered on `server` from now on, except OUTSIDE_WINDOW_TOOLS,
 * while the run window is closed. The first refused call after the window closes stops
 * the running run, so its unfinished jobs carry over: resume_run continues it the next
 * night. Call before registering the tools.
 *
 * An apply-only run (#104) is the user's own Apply now, for jobs they approved or handed back:
 * start_run with apply_only, and every tool while the running run is apply-only, work at
 * any hour.
 */
export function gateByRunWindow(server: McpServer, store: RunStore, opts: PacingOptions): void {
  const register = server.registerTool.bind(server) as unknown as (name: string, config: unknown, cb: Handler) => unknown;
  const patched = (name: string, config: unknown, cb: Handler): unknown =>
    register(name, config, (...args) => {
      if (OUTSIDE_WINDOW_TOOLS.has(name)) return cb(...args);
      if (name === "start_run" && (args[0] as { apply_only?: unknown } | undefined)?.apply_only === true) return cb(...args);
      const latest = store.latestRun();
      if (latest?.status === "running" && latest.applyOnly) return cb(...args);
      let window: WindowView;
      try {
        window = windowAt(loadPipelineConfig(opts.configPath), opts.now());
      } catch (error) {
        return refusal(error);
      }
      if (!window.enabled || window.open) return cb(...args);
      return refuseOutsideWindow(name, window, store);
    });
  (server as unknown as { registerTool: typeof patched }).registerTool = patched;
}

function refuseOutsideWindow(tool: string, window: WindowView, store: RunStore): CallToolResult {
  const hours = `${formatMinutes(window.start)} to ${formatMinutes(window.end)} ${window.timezone}`;
  let text = `Outside the run window (${hours}): ${tool} works only inside it. The window opens at ${window.opensAt}.`;
  const run = store.latestRun();
  if (run?.status === "running") {
    store.lifecycle.stopRun(`run window closed (${hours}); unfinished jobs carry over to the next night`);
    text += ` Run ${run.id} was stopped in phase ${run.phase}; resume_run in the next window carries its unfinished jobs over.`;
  } else if (run?.status === "stopped") {
    text += ` Run ${run.id} is stopped in phase ${run.phase}; resume_run in the next window carries its unfinished jobs over.`;
  }
  return { content: [{ type: "text", text }], isError: true };
}

const budgetShape = z.object({ used: z.number().int(), cap: z.number().int().nullable(), remaining: z.number().int().nullable() });

const siteShape = z.object({
  site: z.enum(SITES),
  night: z.string(),
  views: budgetShape,
  searchViews: budgetShape,
  applications: budgetShape,
  stopped: z.object({ kind: z.enum(WARNING_KINDS), detail: z.string(), at: z.string() }).nullable(),
  nextAt: z.string().nullable(),
  lastAt: z.string().nullable(),
});

const windowShape = z.object({
  enabled: z.boolean(),
  timezone: z.string(),
  start: z.string(),
  end: z.string(),
  open: z.boolean(),
  night: z.string(),
  opensAt: z.string().nullable(),
  closesAt: z.string().nullable(),
});

export function registerSiteTools(server: McpServer, store: RunStore, opts: PacingOptions): void {
  const config = (): PipelineConfig => loadPipelineConfig(opts.configPath);

  server.registerTool(
    "use_site",
    {
      title: "Use a job board",
      description:
        "Call before every page you open on LinkedIn, XING, StepStone or Indeed in the logged-in browser (action search for a search results page, action view for a job page; the browser proxy refuses to open a board page without the matching permit this gives, one page per call) and before an application there (action apply; ready_to_submit counts an application next_application handed out on a board itself, so do not call it for those); do the action only when this succeeds. It counts the action against the site's cap for the night (pipeline.yml; by default LinkedIn 40 job-page views, 16 search pages and 5 Easy Apply applications, XING 5, StepStone and Indeed 10 applications each) and is refused once the cap is reached, while the site is stopped for the night after a warning, or before the site's next allowed time (wait and call again): each counted action draws a random gap between pacing.min_gap_seconds and max_gap_seconds (default 20 to 60) before the next one. Needs a running run. Returns the site's budget for the night and nextAt, the earliest time for its next action.",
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
        "Report the first sign that a job board is watching: a warning, a security checkpoint, a verification prompt (CAPTCHA, code, unusual-activity notice) or a login wall (kind login: the session is logged out; never log in yourself). The site is stopped for the rest of the night: use_site refuses it until the next night. Do not try to get past the prompt; leave the page and flag the job for the user. Works at any hour; the first report of a night is kept (first false when the site was already stopped).",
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
        "Read the run window (whether it is open now, when it next opens or closes, the night now counts for) and, for each job board, tonight's job-page views, search-page views and applications used against the caps, whether it is stopped for the night and why, and when pacing allows its next action.",
      outputSchema: { window: windowShape, sites: z.array(siteShape) },
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(() => {
        const c = config();
        const w = windowAt(c, opts.now());
        return result({
          window: { ...w, start: formatMinutes(w.start), end: formatMinutes(w.end) },
          sites: SITES.map((s) => opts.limits.view(c, s)),
        });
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
