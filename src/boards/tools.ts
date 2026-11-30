// The job-board discovery tools: get_board_searches hands the browser agent the search pages
// to read on each board with the board's budget for the night, and record_board_postings takes
// what it read. They stand apart from run_discovery so the boards can be read while the
// company boards are fetched.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { DiscoveryConfig } from "../discovery/discover.ts";
import { titlePasses } from "../discovery/filters.ts";
import { stableId } from "../discovery/posting.ts";
import { loadSearch, SearchConfigError } from "../discovery/search.ts";
import { BOARD_SYSTEMS } from "../discovery/registry.ts";
import { LogisticsError } from "../discovery/logistics.ts";
import { ProfileSkillsError } from "../discovery/scoring.ts";
import { TrackerError } from "../tracker/tracker.ts";
import { JOB_STATES } from "../pipeline/states.ts";
import { StateError, type RunStore } from "../pipeline/store.ts";
import { loadPipelineConfig, PipelineConfigError, WARNING_KINDS } from "../pacing/config.ts";
import type { PacingOptions } from "../pacing/tools.ts";
import { loadBoards } from "./config.ts";
import { recordBoardPostings } from "./record.ts";
import { searchUrl, SITES, type SiteOrigins } from "./sites.ts";

/** What the board tools need: discovery config, pacing state and origins. */
export interface BoardToolsOptions {
  discovery: DiscoveryConfig;
  pacing: PacingOptions;
  /** Origins in place of the boards' own; settings: see docs/reference.md. */
  origins: SiteOrigins;
}

/**
 * Why the browser agent should stop reading the boards now, or null while the run
 * is still discovering: once the batch is full the background read completes phase
 * discovery, and record_board_postings works only in that phase.
 */
function readingStop(store: RunStore): string | null {
  const run = store.latestRun();
  if (!run || run.status !== "running" || run.phase === "discovery" || run.phase === "warm-up") return null;
  return `Discovery is complete (the run is in phase ${run.phase}): stop reading the job boards and go on with applying.`;
}

const budgetShape = z.object({ used: z.number().int(), cap: z.number().int().nullable(), remaining: z.number().int().nullable(), freeAt: z.string().nullable() });

const searchesOutput = {
  stop: z.string().nullable(),
  sites: z.array(
    z.object({
      site: z.enum(SITES),
      searches: z.array(z.object({ keywords: z.string(), location: z.string(), url: z.string() })),
      views: budgetShape,
      searchViews: budgetShape,
      applications: budgetShape,
      stopped: z.object({ kind: z.enum(WARNING_KINDS), detail: z.string(), at: z.string() }).nullable(),
      nextAt: z.string().nullable(),
      lastAt: z.string().nullable(),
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
      applyOn: z.enum(["company", "board"]),
      applyUrl: z.string(),
      note: z.string().nullable(),
    }),
  ),
};

/** Registers get_board_searches and record_board_postings. */
export function registerBoardTools(server: McpServer, store: RunStore, opts: BoardToolsOptions): void {
  server.registerTool(
    "get_board_searches",
    {
      title: "Get job-board searches",
      description:
        "The job boards to read tonight in the logged-in browser (job_boards in the search settings: LinkedIn, XING, StepStone, Indeed) with the search pages to open on each, and each board's budget for the night: views and applications used against the caps, whether it is stopped after a warning, and nextAt, the earliest time pacing allows its next page. Sites come with the board read longest ago first (lastAt) and a stopped board last: take turns between the boards, one search on the first board listed, then ask again, so every board is read in a round; while use_site says one board is too soon, read another. Read the boards at human speed: one browser tab per board (browser_tabs new, then keep using that tab for the board), call use_site before every page you open on a board (action search for a search results page, action view for a job page; the browser refuses a page opened without it) and only open it when that succeeds, and never type into a login form or solve a CAPTCHA. A login wall, a security checkpoint, a CAPTCHA, a verification prompt or an unusual-activity notice: call report_site_warning (kind login, checkpoint, verification or warning) and leave the board for the night. A stopped board has no searches. Read the search results from the listing pages first: hand each page's cards (id, title, company, location) to check_board_listings and open only the job pages it says to open; read several result pages before recording. Hand what you read to record_board_postings. stop is set once discovery is complete (the batch is full): then there are no searches; stop reading the boards and go on with applying.",
      outputSchema: searchesOutput,
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(() => {
        const boards = loadBoards(opts.discovery.searchPath);
        const config = loadPipelineConfig(opts.pacing.configPath);
        const stop = readingStop(store);
        // The board read longest ago first and a stopped one last, so the agent, taking the
        // first board with a search left each time, takes turns between them: pacing is per
        // board, and in their fixed order the first board took the whole round.
        const views = boards.sites.map((site) => opts.pacing.limits.view(config, site));
        const order = views
          .map((view, i) => ({ view, i }))
          .sort((a, b) => Number(a.view.stopped !== null) - Number(b.view.stopped !== null) || (a.view.lastAt ?? "").localeCompare(b.view.lastAt ?? "") || a.i - b.i)
          .map(({ view }) => view);
        return result({
          stop,
          sites: order.map((view) => {
            const { site } = view;
            return {
              site,
              searches:
                view.stopped === null && stop === null
                  ? boards.searches.map((s) => ({ keywords: s.keywords, location: s.location, url: searchUrl(site, s, opts.origins) }))
                  : [],
              views: view.views,
              searchViews: view.searchViews,
              applications: view.applications,
              stopped: view.stopped,
              nextAt: view.nextAt,
              lastAt: view.lastAt,
            };
          }),
        });
      }),
  );

  server.registerTool(
    "check_board_listings",
    {
      title: "Check job-board listings",
      description:
        "Before opening job pages: give the cards of a board's search result pages (the id from each card's link, and the title; company and location as the card shows them). Says for each whether to open its job page. Not opened: a posting already known (read on an earlier page, round or night: it is not selected again) and a title that names none of the search topics or names an exclusion (the hard filter record_board_postings would apply). It opens no page and counts no view; open only the cards with open true, each after use_site.",
      inputSchema: {
        site: z.enum(SITES),
        listings: z
          .array(
            z.object({
              id: z.string().trim().min(1),
              title: z.string().trim().min(1),
              company: z.string().trim().optional(),
              location: z.string().trim().optional(),
            }),
          )
          .min(1),
      },
      outputSchema: { open: z.number().int(), listings: z.array(z.object({ id: z.string(), open: z.boolean(), reason: z.string().nullable() })) },
      annotations: { readOnlyHint: true },
    },
    ({ site, listings }) =>
      guarded(() => {
        const search = loadSearch(opts.discovery.searchPath);
        const checked = listings.map((l) => {
          const known = store.postings.posting(stableId(site, l.id));
          if (known) return { id: l.id, open: false, reason: `known: first seen ${known.firstSeen}` };
          if (!titlePasses(l.title, search)) return { id: l.id, open: false, reason: "title: names no search topic, or an exclusion" };
          return { id: l.id, open: true, reason: null };
        });
        return result({ open: checked.filter((c) => c.open).length, listings: checked });
      }),
  );

  server.registerTool(
    "record_board_postings",
    {
      title: "Record job-board postings",
      description:
        "In phase discovery: store the postings you read on one job board, from their job pages. Each becomes a job of the run like any other source's: the same posting on a company board or another job board merges into one job, the tracker and the hard filters are applied, and the rest are scored (get_status shows them). Give company_apply_url when the posting links to the company's own application page (an 'Apply on company website' link: read its URL from the snapshot, do not click a LinkedIn apply button); the job is then applied to on that page, the employer's own channel, and a company board the registry can read is added to it as discovered. Without one (applyOn board) the posting is applied to where its apply button leads, decided from the page on screen at apply time (classify_landing): the company's page, an ATS, the board's own form under its nightly application cap, or on LinkedIn its Easy Apply (5 a night). A posting whose url is not a page of the given board, or whose posted_at is not a date, is rejected with the reason.",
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
  return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent };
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
