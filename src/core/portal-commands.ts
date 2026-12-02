// The commands an agent reads a portal with: open its pages under the pacing, ask which cards
// are worth opening, hand over the postings and say how the reading ended. Owns what these
// take and answer; the postings then go the way every source's go.

import { z } from "zod";

import { companyPage, searchUrl, SITES, siteOfUrl, type Site } from "../boards/sites.ts";
import { applyOrigins } from "../applying/runbook.ts";
import { titlePasses } from "../discovery/filters.ts";
import { loadLogistics, type Logistics } from "../discovery/logistics.ts";
import { normalised, stableId } from "../discovery/posting.ts";
import { loadSkills } from "../discovery/scoring.ts";
import { loadSearch, type SearchConfig } from "../discovery/search.ts";
import { dataPaths } from "../config/data-dir.ts";
import { loadPipelineConfig, WARNING_KINDS, type PipelineConfig } from "../pacing/config.ts";
import { PacingError, SiteLimits, type SiteView } from "../pacing/limits.ts";
import { Settings } from "../settings/store.ts";
import { changing, type Command, type Places } from "./command.ts";
import { ledgerMatcher } from "./ledger.ts";
import { savedSearches, type SavedSearch } from "./portal-searches.ts";
import { closeRead, heldRead, type PortalRead } from "./portal-reads.ts";
import { environmentOf } from "./preflight/preflight.ts";
import { Refusal } from "./refusal.ts";
import type { Change } from "./runs.ts";
import { recordRead } from "./source-state.ts";
import { portalBatchStop, takeInPortal } from "./sourcing.ts";
import * as store from "./sourcing-store.ts";
import { holderOf } from "./tasks.ts";

/** What the portal commands read of the user's data. */
export interface PortalPlaces {
  search: SearchConfig;
  logistics: Logistics;
  skills: string[];
  searches: SavedSearch[];
  pacing: PipelineConfig;
  origins: Partial<Record<string, string>>;
  stateDb: string;
}

/** Reads what a portal task needs. Throws when a setting or the profile cannot be read. */
export function portalPlaces(places: Places): PortalPlaces {
  const settings = Settings.open(places.dataDir);
  try {
    const env = environmentOf(places, settings);
    const { profilePath } = dataPaths({ ...env, AUTOPILOT_DATA: places.dataDir, AUTOPILOT_RESUMES: "" });
    return {
      search: loadSearch(settings),
      logistics: loadLogistics(profilePath),
      skills: loadSkills(profilePath),
      searches: savedSearches(settings),
      pacing: loadPipelineConfig(settings),
      origins: applyOrigins(env),
      stateDb: places.stateDb,
    };
  } finally {
    settings.close();
  }
}

function withLimits<T>(user: PortalPlaces, at: string, work: (limits: SiteLimits) => T): T {
  const limits = new SiteLimits(user.stateDb, () => new Date(at));
  try {
    return work(limits);
  } catch (error) {
    if (error instanceof PacingError) throw new Refusal(error.message);
    throw error;
  } finally {
    limits.close();
  }
}

export const readHandedShape = z.strictObject({
  id: z.string(),
  kind: z.literal("read_portal"),
  site: z.enum(SITES),
  expiresAt: z.string(),
  /** The search results pages to read, one for each saved search switched on. */
  searches: z.array(z.strictObject({ keywords: z.string(), location: z.string(), url: z.string() })),
});

export const READ_HOW =
  "A read_portal task: open each search with open_portal_page first (action search), give the cards to check_portal_listings, open only the job pages it says to (open_portal_page with action view before each), hand what you read to record_portal_postings until it says stop, then report_portal. A login wall, a CAPTCHA or any other check is report_portal blocked; never log in or solve one.";

/** A portal read as it is handed to the agent. */
export function handRead(read: PortalRead, user: PortalPlaces): z.infer<typeof readHandedShape> {
  const days = loadDays(user);
  const searches = user.searches
    .filter((s) => s.site === read.site && s.on)
    .map(({ keywords, location }) => ({ keywords, location, url: searchUrl(read.site, { keywords, location, postedWithinDays: days }, user.origins) }));
  return { id: read.id, kind: "read_portal", site: read.site, expiresAt: read.expiresAt, searches };
}

/** Portals are asked for postings no older than a run keeps, and at most a month. */
const loadDays = (user: PortalPlaces): number => Math.min(30, user.search.freshnessDays);

const taskId = z.string().describe("The portal task, for example read-3.");
const onRead = { task_id: taskId, worker: z.string().regex(/^[A-Za-z0-9._-]{1,40}$/).optional() };

function command<I extends z.ZodRawShape>(c: { name: string; title: string; description: string; input: I; output: z.ZodObject }, act: (change: Change, read: PortalRead, input: z.output<z.ZodObject<I>>, user: PortalPlaces) => object): Command {
  return changing({
    ...c,
    givenBy: "agent",
    input: z.strictObject({ ...c.input, ...onRead }),
    before: portalPlaces,
    handle: (change, input, user) => {
      const { task_id, worker } = input as unknown as { task_id: string; worker?: string };
      return act(change, heldRead(change, task_id, holderOf(change.who, worker)), input as never, user);
    },
  });
}

const budget = z.strictObject({ used: z.number(), cap: z.number().nullable(), remaining: z.number().nullable(), freeAt: z.string().nullable() });
const card = { id: z.string().min(1).describe("The portal's own id for the posting."), title: z.string().min(1), company: z.string().min(1), location: z.string() };
const posting = z.strictObject({
  ...card,
  url: z.string().min(1).describe("The posting's page on the portal."),
  description: z.string(),
  postedAt: z.string().nullable(),
  companyApplyUrl: z.string().nullable().describe("The company's own application page the posting links to, if any."),
});

const pages = ({ views, searchViews, nextAt }: SiteView) => ({ views, searchViews, nextAt });

function record(change: Change, site: Site, runId: string, user: PortalPlaces, inputs: z.infer<typeof posting>[]): object {
  const rejected: { entry: string; reason: string }[] = [];
  const read = inputs.flatMap((input) => {
    const entry = `${site} ${input.id}`;
    const reject = (reason: string) => (rejected.push({ entry, reason }), []);
    if (siteOfUrl(input.url, user.origins) !== site) return reject(`url ${input.url} is not a ${site} page`);
    const posted = input.postedAt === null ? null : Date.parse(input.postedAt);
    if (posted !== null && Number.isNaN(posted)) return reject(`postedAt ${input.postedAt} is not a date`);
    const { company, title, location, description } = input;
    const applyUrl = companyPage(input.companyApplyUrl, user.origins).url ?? input.url;
    return [normalised(site, input.id, site, { company, title, location, description }, posted === null ? null : new Date(posted).toISOString(), applyUrl)];
  });
  takeInPortal(change, runId, user, read);
  const kept = new Map(store.postingEntries(change.db, runId).map((p) => [p.id, p]));
  return {
    postings: read.map((p) => {
      const { outcome, reason, jobId } = kept.get(p.id) as store.PostingEntry;
      return { id: p.sourceId, outcome, reason, jobId };
    }),
    rejected,
    stop: portalBatchStop(change.db, runId, user.search),
  };
}

export const PORTAL_COMMANDS: readonly Command[] = [
  command(
    {
      name: "open_portal_page",
      title: "Open a portal page",
      description: "Call before every page you open on the portal of your task (action search for a results page, view for a job page): it counts the page against the portal's caps and pacing, and the browser refuses a page opened without it. Refused once a cap is reached, while the portal is stopped, or too soon after the last page.",
      input: { action: z.enum(["search", "view"]) },
      output: z.strictObject({ views: budget, searchViews: budget, nextAt: z.string().nullable() }),
    },
    (change, read, input, user) => withLimits(user, change.at, (limits) => pages(limits.use(user.pacing, read.site, input.action))),
  ),
  command(
    {
      name: "check_portal_listings",
      title: "Which cards to open",
      description: "Give the cards of a results page. Says for each whether its job page is worth opening: not for a title the search settings reject, a posting already read, or a role the ledger already has.",
      input: { cards: z.array(z.strictObject(card)).min(1).max(200) },
      output: z.strictObject({ cards: z.array(z.strictObject({ id: z.string(), open: z.boolean(), reason: z.string().nullable() })) }),
    },
    (change, read, input, user) => {
      const known = ledgerMatcher(change.db);
      return {
        cards: input.cards.map(({ id, title, company }) => {
          const reason = !titlePasses(title, user.search)
            ? "the title does not pass the search settings"
            : store.storedPosting(change.db, stableId(read.site, id))
              ? "already read"
              : known({ company, role: title, url: "" })
                ? "the ledger has this role"
                : null;
          return { id, open: reason === null, reason };
        }),
      };
    },
  ),
  command(
    {
      name: "record_portal_postings",
      title: "Hand over portal postings",
      description: "The postings you read on the portal of your task. Each is checked against the ledger, filtered and scored at once, and a good one may be selected while you read on. stop says why to stop reading.",
      input: { postings: z.array(posting).min(1).max(100) },
      output: z.strictObject({
        postings: z.array(z.strictObject({ id: z.string(), outcome: z.string(), reason: z.string().nullable(), jobId: z.string().nullable() })),
        rejected: z.array(z.strictObject({ entry: z.string(), reason: z.string() })),
        stop: z.string().nullable(),
      }),
    },
    (change, read, input, user) => record(change, read.site, read.runId, user, input.postings),
  ),
  command(
    {
      name: "report_portal",
      title: "Report a portal read",
      description: "Close your portal task: done when you read what there is or were told to stop; blocked, with what blocked you and a reason, for a login wall, a checkpoint, a verification or a warning. A blocked portal is left alone for 24 hours and the others go on.",
      input: { outcome: z.enum(["done", "blocked"]), block: z.enum(WARNING_KINDS).optional(), reason: z.string().trim().min(1).max(500).optional() },
      output: z.strictObject({ task_id: z.string(), outcome: z.string() }),
    },
    (change, read, input, user) => {
      let error: string | null = null;
      if (input.outcome === "blocked") {
        const { block, reason } = input;
        if (!block || !reason) throw new Refusal("A blocked portal needs what blocked it and a reason.");
        withLimits(user, change.at, (limits) => limits.report(user.pacing, read.site, block, reason));
        error = `${block}: ${reason}`;
      }
      closeRead(change, read, input.outcome, error ?? "read");
      const found = store.countBySource(change.db, read.runId, [...store.OUTCOMES]).find((c) => c.source === read.site)?.n ?? 0;
      store.markSourceRead(change.db, read.runId, { key: read.site, system: read.site, board: read.site, error });
      recordRead(change, read.site, found, error);
      return { task_id: read.id, outcome: input.outcome };
    },
  ),
];
