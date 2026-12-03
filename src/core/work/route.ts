// The route task: before a job found on a job board is tailored, an agent follows it in the
// browser to where it is applied to, and may take the employer's own description. A job with
// no way to apply is dropped, so that the batch holds only jobs that can be applied to. Owns
// the task's commands; what a page is, is decided from the page the pipeline reads itself.

import { z } from "zod";

import { applicationPageKind, BOARD_FORM, EASY_APPLY, LINKEDIN_POSTING_PATH, noFormYet, samePage } from "../../applying/classify-page.ts";
import { capturePage, type PageBrowser } from "../../applying/page.ts";
import { namesPosting, samePostingIds } from "../../applying/portal.ts";
import { applyOrigins, ApplyingError, findRunbook, GENERIC, rewrite } from "../../applying/runbook.ts";
import { siteOfUrl, withOrigin } from "../../boards/sites.ts";
import { htmlToText } from "../../discovery/text.ts";
import { WARNING_KINDS } from "../../pacing/config.ts";
import { Settings } from "../../settings/store.ts";
import { boardsOf, stopBoard, type Boards } from "../boards.ts";
import type { Places } from "../command.ts";
import { environmentOf } from "../preflight/preflight.ts";
import { Refusal } from "../refusal.ts";
import type { Change } from "../runs.ts";
import { appliedElsewhere, countRoutePage, keepDescription, keepRoute, needsRoute, routeOf } from "../routes.ts";
import { postingOfJob } from "../sourcing-store.ts";
import { dropJob, park } from "../stages.ts";
import type { Task } from "../tasks.ts";
import type { AgentStage } from "./stage.ts";

/** The shortest page text taken for a job description; anything shorter is a teaser or a menu. */
const MIN_DESCRIPTION = 400;
/** The longest description kept; the rest of a page is navigation and footer. */
const MAX_DESCRIPTION = 30_000;
/** How many pages may be recorded while following one job before it goes to the user. */
const PAGE_CAP = 8;

interface Following {
  boards: Boards;
  runbooksDir: string;
  origins: Partial<Record<string, string>>;
  browser: PageBrowser | null;
}

function read(places: Places): Following {
  const settings = Settings.open(places.dataDir);
  try {
    const env = environmentOf(places, settings);
    return { boards: boardsOf(places), runbooksDir: env["AUTOPILOT_RUNBOOKS"] || "runbooks", origins: applyOrigins(env), browser: places.browser ?? null };
  } finally {
    settings.close();
  }
}

const handed = z.strictObject({ title: z.string(), company: z.string(), location: z.string(), site: z.string(), postingUrl: z.string() });

type Outcome = "page" | "found" | "none" | "blocked";

interface Seen {
  outcome: Outcome;
  detail: string;
  block: (typeof WARNING_KINDS)[number] | undefined;
  page: { url: string; html: string } | null;
}

const answer = z.strictObject({ status: z.enum(["page", "found", "skipped", "closed", "needs_you"]), url: z.string().nullable(), system: z.string().nullable(), detail: z.string() });
type Answer = z.infer<typeof answer>;

const OVER = "The task is over; ask next_task.";

async function look(user: Following, outcome: Outcome): Promise<{ url: string; html: string } | null> {
  if (outcome === "none" || outcome === "blocked") return null;
  if (!user.browser) throw new Refusal("The browser proxy is not configured (AUTOPILOT_BROWSER_UPSTREAM), so the page cannot be read.");
  try {
    const page = await capturePage(user.browser);
    if (!URL.canParse(page.url) || !/^https?:$/.test(new URL(page.url).protocol)) throw new Refusal(`The browser shows ${page.url}, not a web page: open the job's posting first.`);
    return page;
  } catch (error) {
    if (error instanceof ApplyingError) throw new Refusal(error.message);
    throw error;
  }
}

function toUser(c: Change, task: Task, why: string): Answer {
  park({ ...c, reason: why }, task.jobId, "needs_you", why);
  return { status: "needs_you", url: null, system: null, detail: `${why}. ${OVER}` };
}

function drop(c: Change, task: Task, status: "skipped" | "closed", why: string, cause: "no_way_to_apply" | "posting_closed" | "duplicate"): Answer {
  dropJob({ ...c, reason: why }, task.jobId, cause);
  return { status, url: null, system: null, detail: `${why}. ${OVER}` };
}

function described(c: Change, task: Task, page: { url: string; html: string }): Answer {
  const text = htmlToText(page.html);
  if (text.length < MIN_DESCRIPTION) throw new Refusal(`${page.url} shows only ${text.length} characters of text, not a job description; record the page that describes the job.`);
  keepDescription(c.db, task.jobId, text.slice(0, MAX_DESCRIPTION));
  return { status: "page", url: page.url, system: null, detail: "Description kept. Go on to the application form and record it with outcome found." };
}

/** Another job of the ledger that already stands for the application page `url`; its links are read as the browser would open them. */
function twinOf(c: Change, task: Task, user: Following, url: string, portal: boolean): string | null {
  // A company portal's shared page names no posting, so two jobs on it are not one.
  if (portal && new URL(url).pathname.endsWith(".jsf") && !namesPosting(url)) return null;
  return appliedElsewhere(c.db, task.jobId, (other) => {
    if (!URL.canParse(other.url)) return false;
    const runbook = findRunbook(user.runbooksDir, other.source, other.url);
    const board = siteOfUrl(other.url, user.origins);
    const page = runbook ? rewrite(user.origins, runbook, other.url) : board ? withOrigin(board, other.url, user.origins) : other.url;
    return samePage(page, url) && (!portal || samePostingIds(page, url));
  });
}

function found(c: Change, task: Task, user: Following, page: { url: string; html: string }): Answer {
  const site = siteOfUrl(page.url, user.origins);
  const rules = { runbooksDir: user.runbooksDir, origins: user.origins };
  let kind: ReturnType<typeof applicationPageKind>;
  try {
    kind = applicationPageKind(rules, user.origins, page.url, page.html);
  } catch (error) {
    if (error instanceof ApplyingError) throw new Refusal(error.message);
    throw error;
  }
  if (kind === null) throw new Refusal(noFormYet(page.url, "record_route with outcome found", "call record_route with outcome none"));
  if (kind === "login-wall") {
    // A board's login is the user's own account: never signed into.
    if (site) stopBoard(user.boards, c.at, site, "login", `login wall when following a job: ${page.url}`);
    return toUser(c, task, `the way to apply is behind a login (${page.url})`);
  }
  const runbook = kind === "runbook" ? findRunbook(user.runbooksDir, "", page.url) : null;
  const closed = runbook && Object.entries(runbook.closed.redirectQuery).find(([k, v]) => new URL(page.url).searchParams.get(k) === v);
  if (closed) return drop(c, task, "closed", `posting closed: the way to apply led to ${runbook.system}'s closed-posting page`, "posting_closed");
  let url = page.url;
  if (kind === "linkedin-easy-apply") {
    const posting = LINKEDIN_POSTING_PATH.exec(new URL(url).pathname);
    url = `${new URL(url).origin}${posting?.[1] ?? ""}/`;
  }
  const system = kind === "linkedin-easy-apply" ? EASY_APPLY : kind === "board-form" ? BOARD_FORM : (runbook?.system ?? GENERIC);
  const twin = twinOf(c, task, user, url, system === GENERIC);
  if (twin) return drop(c, task, "skipped", `${url} is the application page of ${twin}; one application per posting`, "duplicate");
  keepRoute(c.db, task.jobId, { system, url, site: system === EASY_APPLY || system === BOARD_FORM ? site : null });
  return { status: "found", url, system, detail: "Recorded. Report the task done." };
}

function record(c: Change, task: Task, user: Following, seen: Seen): Answer {
  const { posting } = postingOfJob(c.db, task.runId, task.jobId);
  if (seen.outcome === "none") return drop(c, task, "skipped", `no way to apply: ${seen.detail}`, "no_way_to_apply");
  if (seen.outcome === "blocked") {
    const site = siteOfUrl(posting.applyUrl, user.origins);
    if (site && seen.block) stopBoard(user.boards, c.at, site, seen.block, seen.detail);
    return toUser(c, task, `blocked while following the job: ${seen.detail}`);
  }
  const page = seen.page as { url: string; html: string };
  return seen.outcome === "page" ? described(c, task, page) : found(c, task, user, page);
}

export const route: AgentStage<Following> = {
  kind: "route",
  takes: ["checked_open"],
  reaches: "checked_open",
  keeps: true,
  exclusive: true,
  wants: (db, jobId, posting) => needsRoute(posting) && routeOf(db, jobId) === null,
  how: "A route task: follow the posting in the browser to where it is applied to (the apply button, the employer's own job page, a careers portal) until a form or the start of one is on screen. open_board_page before every page you open on a job board. record_route with outcome page on the employer's job description, found on the application page, none (with detail) when there is no way to apply, blocked (with block and detail) for a CAPTCHA or any check by the board. Never log in on a board. Then report the task done.",
  handed,
  read,
  handOut(c, task, user) {
    const { posting } = postingOfJob(c.db, task.runId, task.jobId);
    const { title, company, location, applyUrl } = posting;
    return { title, company, location, site: siteOfUrl(applyUrl, user.origins) ?? posting.source, postingUrl: applyUrl };
  },
  finish(c, task) {
    if (!routeOf(c.db, task.jobId)) throw new Refusal(`Job ${task.jobId} has no application page yet: record_route with outcome found, or none.`);
    return { produced: {} };
  },
  commands: (kit) => [
    kit.slow(
      {
        name: "record_route",
        title: "Record where a job is applied to",
        description: "Say what you came to: page (the employer's job description is on screen), found (the application page is), none (no way to apply; give detail), blocked (the board checks or blocks you; give block and detail). The pipeline reads the page itself.",
        input: { outcome: z.enum(["page", "found", "none", "blocked"]), detail: z.string().trim().min(1).max(500).optional(), block: z.enum(WARNING_KINDS).optional() },
        output: answer,
      },
      {
        start(change, task, user, input) {
          if ((input.outcome === "none" || input.outcome === "blocked") && !input.detail) throw new Refusal(`Outcome ${input.outcome} needs detail: what the pages offered.`);
          if (input.outcome === "blocked" && !input.block) throw new Refusal("Outcome blocked needs block: what blocked you.");
          const over = countRoutePage(change.db, task.jobId) > PAGE_CAP;
          return { user, seen: { outcome: input.outcome, detail: input.detail ?? "", block: input.block, page: null } as Seen, over };
        },
        async work({ user, seen, over }) {
          return { user, over, seen: { ...seen, page: over ? null : await look(user, seen.outcome) } };
        },
        record(change, task, { user, seen, over }) {
          return over ? toUser(change, task, `more than ${PAGE_CAP} pages without reaching an application form`) : record(change, task, user, seen);
        },
      },
    ),
  ],
};
