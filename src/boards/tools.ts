// The job-board discovery tools (issue #26): get_board_searches hands the browser agent
// the search pages to read on each board with the board's budget for the night, and
// record_board_postings takes what it read. They stand apart from run_discovery, so the
// boards can be read while the company boards are fetched (#39).

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { DiscoveryConfig } from "../discovery/discover.ts";
import { SearchConfigError } from "../discovery/search.ts";
import { BOARD_SYSTEMS } from "../discovery/registry.ts";
import { LogisticsError } from "../discovery/logistics.ts";
import { ProfileSkillsError } from "../discovery/scoring.ts";
import { TrackerError } from "../discovery/tracker.ts";
import { JOB_STATES } from "../pipeline/states.ts";
import { StateError, type RunStore } from "../pipeline/store.ts";
import { loadPipelineConfig, PipelineConfigError, WARNING_KINDS } from "../pacing/config.ts";
import type { PacingOptions } from "../pacing/tools.ts";
import { loadBoards } from "./config.ts";
import { recordBoardPostings } from "./record.ts";
import { searchUrl, SITES, type SiteOrigins } from "./sites.ts";

export interface BoardToolsOptions {
  discovery: DiscoveryConfig;
  pacing: PacingOptions;
  /** AUTOPILOT_{SITE}_BOARDS: origins in place of the boards' own. */
  origins: SiteOrigins;
}

const budgetShape = z.object({ used: z.number().int(), cap: z.number().int().nullable(), remaining: z.number().int().nullable() });

const searchesOutput = {
  sites: z.array(
    z.object({
      site: z.enum(SITES),
      searches: z.array(z.object({ keywords: z.string(), location: z.string(), url: z.string() })),
      views: budgetShape,
      applications: budgetShape,
      stopped: z.object({ kind: z.enum(WARNING_KINDS), detail: z.string(), at: z.string() }).nullable(),
      nextAt: z.string().nullable(),
    }),
  ),
};

const recordOutput = {
  site: z.enum(SITES),
  found: z.number().int(),
  added: z.number().int(),
  changed: z.number().int(),
  merged: z.number().int(),
  tracked: z.number().int(),
  filtered: z.number().int(),
  discovered: z.array(z.object({ system: z.enum(BOARD_SYSTEMS), board: z.string() })),
  rejected: z.array(z.object({ entry: z.string(), reason: z.string() })),
  postings: z.array(
    z.object({
      sourceId: z.string(),
      id: z.string(),
      jobId: z.string(),
      state: z.enum(JOB_STATES).nullable(),
      reason: z.string().nullable(),
      applyOn: z.enum(["company", "board", "manual"]),
      applyUrl: z.string(),
      note: z.string().nullable(),
    }),
  ),
};

export function registerBoardTools(server: McpServer, store: RunStore, opts: BoardToolsOptions): void {
  server.registerTool(
    "get_board_searches",
    {
      title: "Get job-board searches",
      description:
        "The job boards to read tonight in the logged-in browser (job_boards in search.yml: LinkedIn, XING, StepStone, Indeed) with the search pages to open on each, and each board's budget for the night: views and applications used against the caps, whether it is stopped after a warning, and nextAt, the earliest time pacing allows its next page. Read the boards at human speed: one browser tab per board (browser_tabs new, then keep using that tab for the board), call use_site with action view before every page you open on a board (search pages and job pages) and only open it when that succeeds, and never type into a login form or solve a CAPTCHA. A login wall, a security checkpoint, a CAPTCHA, a verification prompt or an unusual-activity notice: call report_site_warning (kind login, checkpoint, verification or warning) and leave the board for the night. A stopped board has no searches. Hand what you read to record_board_postings.",
      outputSchema: searchesOutput,
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(() => {
        const boards = loadBoards(opts.discovery.searchPath);
        const config = loadPipelineConfig(opts.pacing.configPath);
        return result({
          sites: boards.sites.map((site) => {
            const view = opts.pacing.limits.view(config, site);
            return {
              site,
              searches:
                view.stopped === null
                  ? boards.searches.map((s) => ({ keywords: s.keywords, location: s.location, url: searchUrl(site, s, opts.origins) }))
                  : [],
              views: view.views,
              applications: view.applications,
              stopped: view.stopped,
              nextAt: view.nextAt,
            };
          }),
        });
      }),
  );

  server.registerTool(
    "record_board_postings",
    {
      title: "Record job-board postings",
      description:
        "In phase discovery: store the postings you read on one job board, from their job pages. Each becomes a job of the run like any other source's: the same posting on a company board or another job board merges into one job, the tracker and the hard filters are applied, and the rest are scored (get_status shows them). Give company_apply_url when the posting links to the company's own application page (an 'Apply on company website' link: read its URL from the snapshot, do not click a LinkedIn apply button); the job is then applied to on that page, and a company board the registry can read is added to it as discovered. Without one, a XING, StepStone or Indeed posting (applyOn board) is applied to where its apply button leads, decided from the page on screen at apply time (classify_landing): the company's page, an ATS, or the board's own form under its nightly application cap. A LinkedIn posting without one is left for Harsh to apply to by hand (applyOn manual): nothing is ever applied to on LinkedIn, and Easy Apply is never clicked. A posting whose url is not a page of the given board, or whose posted_at is not a date, is rejected with the reason.",
      inputSchema: {
        site: z.enum(SITES),
        postings: z
          .array(
            z.object({
              id: z.string().trim().min(1).describe("The board's own id for the posting, from its URL (LinkedIn /jobs/view/{id}, Indeed jk={id})."),
              url: z.string().trim().min(1).describe("The posting's job page on the board."),
              title: z.string().trim().min(1),
              company: z.string().trim().min(1),
              location: z.string().trim().min(1),
              description: z.string().trim().min(1).describe("The posting's full text, as the job page shows it."),
              posted_at: z.string().trim().min(1).nullable().optional().describe("When it was posted, as an ISO date; work it out from '3 days ago'."),
              company_apply_url: z.string().trim().min(1).nullable().optional(),
            }),
          )
          .min(1),
      },
      outputSchema: recordOutput,
    },
    ({ site, postings }) =>
      guarded(() =>
        result({
          ...recordBoardPostings(
            store,
            opts.discovery,
            opts.origins,
            site,
            postings.map((p) => ({
              id: p.id,
              url: p.url,
              title: p.title,
              company: p.company,
              location: p.location,
              description: p.description,
              postedAt: p.posted_at ?? null,
              companyApplyUrl: p.company_apply_url ?? null,
            })),
          ),
        }),
      ),
  );
}

function result(structuredContent: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }], structuredContent };
}

function guarded(fn: () => CallToolResult): CallToolResult {
  try {
    return fn();
  } catch (error) {
    if (
      error instanceof StateError ||
      error instanceof SearchConfigError ||
      error instanceof PipelineConfigError ||
      error instanceof LogisticsError ||
      error instanceof ProfileSkillsError ||
      error instanceof TrackerError
    ) {
      return { content: [{ type: "text", text: error.message }], isError: true };
    }
    throw error;
  }
}
