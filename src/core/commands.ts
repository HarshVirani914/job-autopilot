// The command list: the only place a command is defined. The agent tools, the dashboard's
// HTTP API and the CLI are generated from it, so a command added here appears on all of
// them with the same inputs and refusals. Owns names, schemas and who may give each; the
// work is in the module a handler calls.

import { artefactFolders, retentionShape, sweep } from "./retention.ts";
import { join, resolve } from "node:path";

import { z } from "zod";

import { loadSearch } from "../discovery/search.ts";
import { SITES, type Site } from "../pacing/config.ts";
import { Settings } from "../settings/store.ts";

import { boardOf, boardShape } from "./board.ts";
import { boardsOf, jobsHeldByBoards } from "./boards.ts";
import { carryOver } from "./carry.ts";
import { ANSWER_COMMANDS } from "./answer-commands.ts";
import { JOB_DOCUMENT_COMMANDS } from "./job-documents.ts";
import { PROVISIONAL_COMMANDS } from "./provisional-commands.ts";
import { changing, reading, working, type Command, type Places } from "./command.ts";
import { appendEvent, eventShape, eventsOf } from "./events.ts";
import { checkFolder, exportTables, writeExport } from "./export.ts";
import { addDocument, checkNotImported, documentListShape, documentOf, exportDocuments, importDocuments, incoming, listDocuments, pagesOf, perLanguageShape, readForImport, removeRule, restoreDocument, setAttachments, setRule } from "./documents.ts";
import { exportFacts, factDetailShape, factOf, factShape, importFacts, listFacts, restoreFact, saveFact } from "./facts.ts";
import { addByHand, applicationShape, applications, APPLICATION_STATUSES, updateApplication, importOldStores, importShape, imports, jobShape, ledgerJob, ledgerJobs, reportShape } from "./ledger.ts";
import { finishEdit, letterOf, makeEdit, paragraphShape, startEdit, type Edited } from "./letter.ts";
import { DAYS, readSchedule, removeSchedule, setSchedule, type Schedule } from "./schedule.ts";
import { HARNESSES, harnessConnects, listHarnesses, skillsStillUsed } from "./harnesses.ts";
import { HEADLESS_HARNESSES, installPlugin, PLUGIN_HARNESSES, removePlugin, targetOf, type Installed } from "./plugins.ts";
import { remindersFor } from "./reminders.ts";
import { askForMail, mailShape, mailState, replies, replyShape, settleReply } from "./replies.ts";
import { environmentOf, preflightShape, refusalOf, runPreflight } from "./preflight/preflight.ts";
import { readRunHistory, readTracker, withTracker, type Reading } from "./old-stores.ts";
import { Refusal } from "./refusal.ts";
import { approveJob, DROP_CAUSES, dropJob, handBackJob, jobRecord, jobsWaiting, recordShape, retryJob, skipJob, waitingShape } from "./stages.ts";
import { shareShape, sharesEdit, sharesInput, sharesOf } from "./shares.ts";
import { addBoard, findBoard, listedBoards, previewBoard, previewShape, removeBoard } from "./own-boards.ts";
import { addSearch, changeSearch, savedSearches, savedSearchShape, withSettings } from "./portal-searches.ts";
import { entryOf, forgetSource, portalEntry, sourceState, sourceStateShape, switchSource } from "./source-state.ts";
import { sourceKey } from "./sources/list.ts";
import { configuredSources, type Configured } from "./sourcing.ts";
import { TASK_COMMANDS } from "./task-commands.ts";
import { cancelTasks, renewTasks } from "./tasks.ts";
import { closeRun, findRun, latestRun, resumeRun, runShape, startRun, stopRun, type Change } from "./runs.ts";
import { OUTCOMES, postingEntries, postingEntryShape, retryFailedSourcing, sourcingOf, sourcingShape } from "./sourcing-store.ts";

const reason = z.string().trim().min(1).max(500).optional().describe("Why, kept in the event log.");
const boardAddress = z.string().trim().min(1).max(2000).describe("The address of a career page or of a board on an applicant tracking system.");
const searchName = z.string().describe("The search, as list_searches names it.");

const onSearch = (change: Change, id: string, kind: string, why: string | undefined, to: string): void =>
  appendEvent(change.db, { subject: { kind: "source", id }, kind, who: change.who, reason: why ?? "", change: { from: null, to }, at: change.at });

/** Everything the list of sources names: the portals first, then what the pipeline reads. */
const entries = (configured: Configured) => [...configured.portals.map(portalEntry), ...configured.sources.map(entryOf)];

const runId = z.string().optional().describe("The run, for example run-3; without it, the open one.");
const oneRun = z.strictObject({ run: runShape });
const jobId = z.string().describe("The job, for example job-3.");
const oneJob = z.strictObject({ job_id: jobId, reason });

/** A command that moves one job and answers with its record. */
function onJob(name: string, title: string, description: string, act: (change: Change, id: string) => void): Command {
  return changing({
    name,
    title,
    description,
    givenBy: "both",
    input: oneJob,
    output: recordShape,
    handle: (change, input) => {
      act(change, input.job_id);
      return jobRecord(change.db, input.job_id);
    },
  });
}

const factPath = z.string().trim().min(1).max(300).describe("profile/personal_profile.yml, or a story card as stories/<name>.yml.");

const documentFile = z.string().trim().min(1).max(200).describe("The document's file name, as list_documents gives it.");

/** Where the user's facts and documents are, with the environment the settings give. */
function factPlaces(places: Places): { dataDir: string; env: Record<string, string | undefined> } {
  const settings = Settings.open(places.dataDir);
  try {
    return { dataDir: places.dataDir, env: environmentOf(places, settings) };
  } finally {
    settings.close();
  }
}

const scheduleShape = z.strictObject({
  harness: z.enum(HEADLESS_HARNESSES),
  days: z.array(z.enum(DAYS)),
  time: z.string(),
  dryRun: z.boolean(),
  wrapper: z.string(),
  lastStart: z.strictObject({ at: z.string(), ok: z.boolean(), exit: z.number().int(), log: z.string() }).nullable(),
});

const describeSchedule = (s: Schedule): string => `${s.harness} ${s.dryRun ? "dry" : "live"} ${s.days.join(",")} ${s.time}`;

export const COMMANDS: readonly Command[] = [
  ...ANSWER_COMMANDS,
  ...PROVISIONAL_COMMANDS,
  ...JOB_DOCUMENT_COMMANDS,
  changing({
    name: "start_run",
    title: "Start run",
    description:
      "Start a new run, which carries over the jobs earlier runs left unfinished and then sources, scores and selects what fills the batch; get_status shows how far it is. With dry_run true nothing is ever submitted. Refused while a run is running or stopped, and when a required preflight check fails. Portals that are not logged in are left out of the run.",
    givenBy: "both",
    input: z.strictObject({ dry_run: z.boolean().default(false), reason }),
    output: z.strictObject({ run: runShape, preflight: preflightShape }),
    before: runPreflight,
    handle: (change, input, preflight) => {
      // The run is started first, so that an open run is what a refusal names; a failed check rolls it back.
      const run = startRun(change, input.dry_run, preflight.leftOut);
      if (!preflight.ok) throw new Refusal(refusalOf(preflight));
      carryOver(change, run.id);
      return { run, preflight };
    },
  }),
  reading({
    name: "preflight",
    title: "Preflight",
    description: "The checklist a run must pass before it starts: what is missing, what to do about it, and which portals would be left out.",
    givenBy: "both",
    input: z.strictObject({}),
    output: z.strictObject({ preflight: preflightShape }),
    handle: (_db, _input, places, now) => ({ preflight: runPreflight(places, now) }),
  }),
  changing({
    name: "stop_run",
    title: "Stop run",
    description: "Stop the running run. It can then be resumed or closed.",
    givenBy: "both",
    input: z.strictObject({ run_id: runId, reason }),
    output: oneRun,
    handle: (change, input) => ({ run: stopRun(change, input.run_id) }),
  }),
  changing({
    name: "resume_run",
    title: "Resume run",
    description: "Resume a stopped run; sourcing goes on with the sources not read yet, and one that failed is tried again. A closed run is never resumed.",
    givenBy: "both",
    input: z.strictObject({ run_id: runId, reason }),
    output: oneRun,
    handle: (change, input) => {
      const run = resumeRun(change, input.run_id);
      retryFailedSourcing(change.db, run.id);
      renewTasks(change, run.id);
      return { run };
    },
  }),
  changing({
    name: "close_run",
    title: "Close run",
    description: "Close a stopped run for good, so that it can never be resumed.",
    givenBy: "both",
    input: z.strictObject({ run_id: runId, reason }),
    output: oneRun,
    handle: (change, input) => {
      const run = closeRun(change, input.run_id);
      cancelTasks(change, run.id);
      return { run };
    },
  }),
  reading({
    name: "get_status",
    title: "Run status",
    description: "The newest run, or null before the first, how far its sourcing is, and its events: who changed what, why and when.",
    givenBy: "both",
    input: z.strictObject({}),
    output: z.strictObject({ run: runShape.nullable(), sourcing: sourcingShape.nullable(), events: z.array(eventShape) }),
    handle: (db) => {
      const run = latestRun(db);
      return { run, sourcing: run ? sourcingOf(db, run.id) : null, events: run ? eventsOf(db, { kind: "run", id: run.id }) : [] };
    },
  }),
  reading({
    name: "get_board",
    title: "The run's board",
    description: "The newest run as one picture: what each source gave, how many of the batch stand at each stage, who is working on which job and why a job waits.",
    givenBy: "both",
    input: z.strictObject({}),
    output: boardShape,
    handle: (db, _input, places, now) => boardOf(db, jobsHeldByBoards(db, boardsOf(places), now.toISOString())),
  }),
  reading({
    name: "list_sources",
    title: "Sources",
    description: "Every source a run may read: whether it is on, switched off or paused after failing, when it was last read, how many postings it gave and what failed.",
    givenBy: "both",
    input: z.strictObject({}),
    output: z.strictObject({ sources: z.array(sourceStateShape), shares: z.array(shareShape) }),
    handle: (db, _input, places, now) => {
      const configured = configuredSources(places, now);
      const listed = listedBoards(places);
      return { sources: entries(configured).map((s) => sourceState(db, s, listed, configured.stops.get(s.system as Site))), shares: sharesOf(configured.search) };
    },
  }),
  changing({
    name: "set_source",
    title: "Switch a source",
    description: "Switch a source on or off. A source that is off is not read; switching on also ends a pause and forgets the failures.",
    givenBy: "user",
    input: z.strictObject({ source: z.string().describe("The source, as list_sources names it."), on: z.boolean(), reason }),
    output: z.strictObject({ source: sourceStateShape }),
    before: (places, now) => ({ configured: configuredSources(places, now), listed: listedBoards(places) }),
    handle: (change, input, { configured, listed }) => {
      const source = entries(configured).find((s) => s.key === input.source);
      if (!source) throw new Refusal(`There is no source ${input.source}.`);
      switchSource(change, input.source, input.on);
      return { source: sourceState(change.db, source, listed, configured.stops.get(source.system as Site)) };
    },
  }),
  working({
    name: "preview_board",
    title: "Preview a company board",
    description: "Recognise the application system behind a career page or board address and read the board once. Nothing is saved.",
    givenBy: "user",
    input: z.strictObject({ url: boardAddress }),
    output: previewShape,
    start: (_change, input) => input.url,
    work: async (url, places) => previewBoard(places, await findBoard(url), new Date()),
    finish: (_change, _input, _started, preview) => preview,
  }),
  working({
    name: "add_board",
    title: "Add a company board",
    description: "List a company board, given by its address or its career page, so that runs read it. A board already listed is refused.",
    givenBy: "user",
    input: z.strictObject({ url: boardAddress, company: z.string().trim().min(1).max(200).optional().describe("The company's name, where the board gives only its own."), reason }),
    output: z.strictObject({ source: sourceStateShape }),
    start: (change, input) => ({ url: input.url, company: input.company, who: change.who }),
    work: async ({ url, company, who }, places) => {
      const key = addBoard(places, await findBoard(url), company, who);
      const source = configuredSources(places, new Date()).sources.find((s) => sourceKey(s) === key);
      return { source: source as NonNullable<typeof source>, listed: listedBoards(places) };
    },
    finish: (change, input, _started, { source, listed }) => {
      const key = sourceKey(source);
      appendEvent(change.db, { subject: { kind: "source", id: key }, kind: "board_added", who: change.who, reason: input.reason ?? "", change: { from: null, to: "listed" }, at: change.at });
      return { source: sourceState(change.db, entryOf(source), listed) };
    },
  }),
  working({
    name: "remove_board",
    title: "Remove a company board",
    description: "Take a company board out of the settings. A board only the collected set has cannot be removed; switch it off instead.",
    givenBy: "user",
    input: z.strictObject({ source: z.string().describe("The source, as list_sources names it."), reason }),
    output: z.strictObject({ removed: z.string() }),
    start: (change, input) => ({ source: input.source, who: change.who }),
    work: async ({ source, who }, places) => removeBoard(places, source, who),
    finish: (change, input) => {
      forgetSource(change.db, input.source);
      appendEvent(change.db, { subject: { kind: "source", id: input.source }, kind: "board_removed", who: change.who, reason: input.reason ?? "", change: { from: "listed", to: "removed" }, at: change.at });
      return { removed: input.source };
    },
  }),
  reading({
    name: "list_searches",
    title: "Saved searches",
    description: "The searches saved per job portal: what an agent reads on each.",
    givenBy: "both",
    input: z.strictObject({}),
    output: z.strictObject({ searches: z.array(savedSearchShape) }),
    handle: (_db, _input, places) => ({ searches: withSettings(places.dataDir, savedSearches) }),
  }),
  working({
    name: "add_search",
    title: "Save a search",
    description: "Save a search on a job portal, which runs then read. The same search is not saved twice.",
    givenBy: "user",
    input: z.strictObject({ site: z.enum(SITES), keywords: z.string().trim().min(1).max(200), location: z.string().trim().min(1).max(200).default("Deutschland"), reason }),
    output: z.strictObject({ search: savedSearchShape }),
    start: (change, input) => ({ search: { site: input.site, keywords: input.keywords, location: input.location }, who: change.who }),
    work: async ({ search, who }, places) => withSettings(places.dataDir, (settings) => addSearch(settings, search, who)),
    finish: (change, input, _started, search) => {
      onSearch(change, search.id, "search_added", input.reason, "saved");
      return { search };
    },
  }),
  working({
    name: "set_search",
    title: "Switch a saved search",
    description: "Switch a saved search on or off.",
    givenBy: "user",
    input: z.strictObject({ search: searchName, on: z.boolean(), reason }),
    output: z.strictObject({ search: z.string(), on: z.boolean() }),
    start: (change, input) => ({ search: input.search, on: input.on, who: change.who }),
    work: async ({ search, on, who }, places) => withSettings(places.dataDir, (settings) => changeSearch(settings, search, on, who)),
    finish: (change, input) => {
      onSearch(change, input.search, "search_switched", input.reason, input.on ? "on" : "off");
      return { search: input.search, on: input.on };
    },
  }),
  working({
    name: "remove_search",
    title: "Remove a saved search",
    description: "Remove a saved search.",
    givenBy: "user",
    input: z.strictObject({ search: searchName, reason }),
    output: z.strictObject({ removed: z.string() }),
    start: (change, input) => ({ search: input.search, who: change.who }),
    work: async ({ search, who }, places) => withSettings(places.dataDir, (settings) => changeSearch(settings, search, null, who)),
    finish: (change, input) => {
      onSearch(change, input.search, "search_removed", input.reason, "removed");
      return { removed: input.search };
    },
  }),
  working({
    name: "set_shares",
    title: "Set shares and budgets",
    description: "Set the share of the batch each kind of source fills first and the most fresh postings a run takes from it, or take a country's shares.",
    givenBy: "user",
    input: z.strictObject({ ...sharesInput, reason }),
    output: z.strictObject({ shares: z.array(shareShape) }),
    start: (change, input, places) => ({ edit: sharesEdit(input), who: change.who, before: sharesOf(configuredSources(places, new Date(change.at)).search) }),
    work: async ({ edit, who }, places) => {
      const settings = Settings.open(places.dataDir);
      try {
        settings.apply(edit, who);
        return sharesOf(loadSearch(settings));
      } finally {
        settings.close();
      }
    },
    finish: (change, input, started, shares) => {
      const words = (rows: typeof shares) => rows.map((r) => `${r.kind} ${r.share}${r.budget === null ? "" : ` up to ${r.budget}`}`).join(", ");
      appendEvent(change.db, { subject: { kind: "source", id: "shares" }, kind: "shares_set", who: change.who, reason: input.reason ?? "", change: { from: words(started.before), to: words(shares) }, at: change.at });
      return { shares };
    },
  }),
  reading({
    name: "list_postings",
    title: "A run's postings",
    description: "Every posting a run sourced and what became of it: filtered, known to the ledger, merged, scored, selected or left out, with the reason and the score.",
    givenBy: "both",
    input: z.strictObject({ run_id: runId, outcome: z.enum(OUTCOMES).optional().describe("Only postings with this outcome.") }),
    output: z.strictObject({ postings: z.array(postingEntryShape) }),
    handle: (db, input) => {
      const run = input.run_id === undefined ? latestRun(db) : findRun(db, input.run_id);
      return { postings: run ? postingEntries(db, run.id, input.outcome) : [] };
    },
  }),
  changing({
    name: "import_ledger",
    title: "Import into the ledger",
    description:
      "Take the tracker's rows and the history of earlier runs into the ledger, one entry per role. Safe to repeat. Reports the rows read and stored per store, and marks a store as replaced only when every row is stored.",
    givenBy: "both",
    input: z.strictObject({ reason }),
    output: z.strictObject({ sources: z.array(reportShape) }),
    before: (places): Reading[] => [readTracker(places.dataDir), readRunHistory(places.stateDb)],
    handle: (change, _input, readings) => ({ sources: importOldStores(change, readings) }),
  }),
  reading({
    name: "list_ledger",
    title: "List the ledger",
    description: "Every role the user has been in touch with, and where the import stands. With job_id, that entry and its events.",
    givenBy: "both",
    input: z.strictObject({ job_id: z.string().optional().describe("One entry, for example job-3.") }),
    output: z.strictObject({ jobs: z.array(jobShape), imports: z.array(importShape), events: z.array(eventShape) }),
    handle: (db, input) => {
      const jobs = input.job_id === undefined ? ledgerJobs(db) : [ledgerJob(db, input.job_id)];
      return { jobs, imports: imports(db), events: input.job_id === undefined ? [] : eventsOf(db, { kind: "job", id: input.job_id }) };
    },
  }),
  reading({
    name: "list_needs_you",
    title: "What needs you",
    description: "Every job that waits for the user: where it stopped, why, and whether it asks for their approval.",
    givenBy: "both",
    input: z.strictObject({}),
    output: z.strictObject({ jobs: z.array(waitingShape) }),
    handle: (db) => ({ jobs: jobsWaiting(db) }),
  }),
  reading({
    name: "list_applications",
    title: "Applications",
    description: "The tracker: every application, made by the user or by Otium, with its status, contacts, notes, follow-up date and deadline, and why it is due when it is.",
    givenBy: "both",
    input: z.strictObject({}),
    output: z.strictObject({ applications: z.array(applicationShape) }),
    handle: (db, _input, places, now) => ({ applications: applications(db, remindersFor(places.dataDir, now)) }),
  }),
  changing({
    name: "update_application",
    title: "Update an application",
    description: "Set what happened to an application after applying, and keep contacts, notes, a follow-up date and a deadline on it. Only what you give changes. Refused for a role that was never applied to.",
    givenBy: "both",
    input: z.strictObject({
      job_id: jobId,
      status: z.enum(APPLICATION_STATUSES.filter((s) => s !== "Submitted")).optional(),
      contacts: z.string().trim().max(2000).optional(),
      notes: z.string().trim().max(5000).optional(),
      follow_up: z.union([z.iso.date(), z.literal("")]).optional().describe("The day to follow up, as 2026-12-24; empty takes it away."),
      deadline: z.union([z.iso.date(), z.literal("")]).optional().describe("The day something is due, as 2026-12-24; empty takes it away."),
      reason,
    }),
    output: z.strictObject({ job: jobShape }),
    // The tracker creates its table, and takes in an old tracker.yml, on its own connection.
    before: (places) => withTracker(places.dataDir, () => undefined),
    handle: (change, input) => ({
      job: updateApplication(change, input.job_id, { status: input.status, contacts: input.contacts, notes: input.notes, followUp: input.follow_up === undefined ? undefined : input.follow_up || null, deadline: input.deadline === undefined ? undefined : input.deadline || null }),
    }),
  }),
  changing({
    name: "read_replies",
    title: "Read the replies",
    description: "Ask the Otium service to read the mailbox for employer replies now; it also does so by itself. list_replies shows what came of it.",
    givenBy: "both",
    input: z.strictObject({ reason }),
    output: z.strictObject({ mail: mailShape }),
    handle: (change) => {
      askForMail(change);
      return { mail: mailState(change.db) };
    },
  }),
  reading({
    name: "list_replies",
    title: "Employer replies",
    description: "The replies read from the mailbox, which application each answers, those the user has to place, and when the mailbox was last read. No mail's text is kept.",
    givenBy: "both",
    input: z.strictObject({}),
    output: z.strictObject({ replies: z.array(replyShape), mail: mailShape }),
    handle: (db) => ({ replies: replies(db), mail: mailState(db) }),
  }),
  changing({
    name: "settle_reply",
    title: "Place a reply",
    description: "Say which application a reply that could not be placed answers, which moves its status as the mail reads; without job_id it answers none.",
    givenBy: "user",
    input: z.strictObject({ reply_id: z.string().describe("The reply, as list_replies names it."), job_id: jobId.optional(), reason }),
    output: z.strictObject({ reply: replyShape }),
    // The tracker creates its table, and takes in an old tracker.yml, on its own connection.
    before: (places) => withTracker(places.dataDir, () => undefined),
    handle: (change, input) => ({ reply: settleReply(change, input.reply_id, input.job_id ?? null) }),
  }),
  changing({
    name: "add_application",
    title: "Add an application",
    description: "Add an application the user made themselves, so that no run works on the role. Refused when the ledger already has it.",
    givenBy: "both",
    input: z.strictObject({
      company: z.string().trim().min(1).max(200),
      role: z.string().trim().min(1).max(200),
      url: z
        .string()
        .trim()
        .max(2000)
        .refine((u) => u === "" || /^https?:\/\//i.test(u), "a web address starting with http:// or https://")
        .default("")
        .describe("The posting, when there is one."),
      status: z.enum(APPLICATION_STATUSES.filter((s) => s !== "Submitted")).default("Applied"),
      reason,
    }),
    output: z.strictObject({ job: jobShape }),
    // The tracker creates its table, and takes in an old tracker.yml, on its own connection.
    before: (places) => withTracker(places.dataDir, () => undefined),
    handle: (change, input) => ({ job: addByHand(change, input) }),
  }),
  reading({
    name: "get_job",
    title: "A job's record",
    description: "One job: its ledger entry, where it stands, every stage it passed with what that took in and produced, and its events.",
    givenBy: "both",
    input: z.strictObject({ job_id: jobId }),
    output: recordShape,
    handle: (db, input) => jobRecord(db, input.job_id),
  }),
  reading({
    name: "get_letter",
    title: "A job's cover letter",
    description: "The paragraphs of a job's cover letter, and whether it may be edited now.",
    givenBy: "both",
    input: z.strictObject({ job_id: jobId }),
    output: z.strictObject({ jobId: z.string(), paragraphs: z.array(paragraphShape), editable: z.boolean() }),
    handle: (db, input, places) => letterOf(db, places, input.job_id),
  }),
  working({
    name: "edit_letter",
    title: "Edit a cover letter",
    description: "Rewrite paragraphs of the letter of a job that waits for your approval. The documents are rebuilt and checked against your facts; a wording that adds to them is refused and nothing changes. An empty text takes the paragraph out.",
    givenBy: "user",
    input: z.strictObject({
      job_id: jobId,
      paragraphs: z.array(z.strictObject({ index: z.number().int().min(0), text: z.string().max(5000) })).min(1),
      approve: z.boolean().default(false).describe("Approve the job once the edit passes."),
      reason,
    }),
    output: recordShape,
    start: (change, input, places) => ({ ...startEdit(change, places, input.job_id), jobId: input.job_id, paragraphs: input.paragraphs }),
    work: (editing, places) => makeEdit(editing, places, editing.jobId, editing.paragraphs),
    finish: (change, input, _editing, edited: Edited) => {
      finishEdit(change, input.job_id, edited, input.approve);
      return jobRecord(change.db, input.job_id);
    },
  }),
  onJob("approve_job", "Approve a job", "Say yes to a job that waits for your approval: held by the gate, or about to be submitted. It goes on from the stage where it stopped.", approveJob),
  onJob("skip_job", "Skip a job", "Pass on a job. It is not worked on again.", skipJob),
  onJob("retry_job", "Retry a job", "Send a retrying job on from the stage where it stopped.", retryJob),
  onJob("hand_back_job", "Hand a job back", "Give a job that needed the user back, to go on from the stage where it stopped. The reason is the note.", handBackJob),
  changing({
    name: "drop_job",
    title: "Drop a job",
    description:
      "End a job for a reason, which is required. With cause posting_closed the job is closed; with already_applied the ledger and the tracker have the role as Applied.",
    givenBy: "both",
    input: z.strictObject({ job_id: jobId, reason: reason.unwrap().describe("Why, kept on the job and in the event log."), cause: z.enum(DROP_CAUSES).default("other") }),
    output: recordShape,
    // The tracker creates its table, and takes in an old tracker.yml, on its own connection.
    before: (places) => withTracker(places.dataDir, () => undefined),
    handle: (change, input) => {
      dropJob(change, input.job_id, input.cause);
      return jobRecord(change.db, input.job_id);
    },
  }),
  changing({
    name: "import_facts",
    title: "Import profile and stories",
    description: "Take in the profile and every story card from the user data directory as approved versions. A file the approved version already matches adds nothing, and no file is changed.",
    givenBy: "user",
    input: z.strictObject({}),
    output: z.strictObject({ added: z.array(z.strictObject({ path: z.string(), version: z.number().int() })), unchanged: z.number().int() }),
    before: factPlaces,
    handle: (change, _input, { dataDir, env }) => importFacts(change, dataDir, env),
  }),
  reading({
    name: "list_facts",
    title: "Profile and stories",
    description: "The approved version of the profile and of every story card, and whether the user's file now says something else.",
    givenBy: "both",
    input: z.strictObject({}),
    output: z.strictObject({ facts: z.array(factShape) }),
    handle: (db, _input, places) => ({ facts: listFacts(db, places.dataDir, factPlaces(places).env) }),
  }),
  reading({
    name: "get_fact",
    title: "One fact",
    description: "One version of the profile or a story card, what it changed and every version before it. Only the user changes a fact; an agent proposes a sentence as a provisional item.",
    givenBy: "both",
    input: z.strictObject({ path: factPath, version: z.number().int().positive().optional() }),
    output: factDetailShape,
    handle: (db, input) => factOf(db, input.path, input.version),
  }),
  changing({
    name: "save_fact",
    title: "Save a fact",
    description: "Approve a new text for the profile or a story card as its next version. The user's file is not written.",
    givenBy: "user",
    input: z.strictObject({ path: factPath, content: z.string().max(200_000), based_on: z.number().int().min(0).describe("The version the text was edited from; 0 for a new story card."), note: z.string().trim().max(200).optional() }),
    output: factDetailShape,
    handle: (change, input) => {
      saveFact(change, input.path, input.content, input.based_on, input.note ?? "");
      return factOf(change.db, input.path);
    },
  }),
  changing({
    name: "restore_fact",
    title: "Restore a fact",
    description: "Approve an earlier version of the profile or a story card again, as a new version.",
    givenBy: "user",
    input: z.strictObject({ path: factPath, version: z.number().int().positive() }),
    output: factDetailShape,
    handle: (change, input) => {
      restoreFact(change, input.path, input.version);
      return factOf(change.db, input.path);
    },
  }),
  changing({
    name: "export_facts",
    title: "Export profile and stories",
    description: "Write the approved versions into a folder, by default over the files in the user data directory. A file that is replaced is kept beside it.",
    givenBy: "user",
    input: z.strictObject({ folder: z.string().trim().min(1).max(1000).optional().describe("An absolute path; without one, the user data directory.") }),
    output: z.strictObject({ folder: z.string(), written: z.array(z.string()), backups: z.array(z.string()) }),
    before: factPlaces,
    handle: (change, input, { dataDir, env }) => exportFacts(change, dataDir, env, input.folder),
  }),
  working({
    name: "import_documents",
    title: "Import documents",
    description: "Take in documents.yml and the PDFs it names, once. No file is changed; a named file that is missing or cannot be used is listed.",
    givenBy: "user",
    input: z.strictObject({}),
    output: z.strictObject({ added: z.array(z.string()), skipped: z.array(z.strictObject({ file: z.string(), why: z.string() })) }),
    start: (change, _input, places) => {
      checkNotImported(change.db);
      return factPlaces(places);
    },
    work: ({ dataDir, env }) => readForImport(dataDir, env),
    finish: (change, _input, _started, read) => importDocuments(change, read),
  }),
  reading({
    name: "list_documents",
    title: "Documents",
    description: "The upload rules, the documents kept for them with every version, and the rules whose document is missing.",
    givenBy: "both",
    input: z.strictObject({}),
    output: documentListShape,
    handle: (db) => listDocuments(db),
  }),
  working({
    name: "upload_document",
    title: "Upload a document",
    description: "Keep a PDF of at most 10 MB as the next version of a document: its content as base64, or the path of a file on this computer.",
    givenBy: "user",
    input: z.strictObject({ file: z.string().trim().min(1).max(200).optional(), content: z.string().max(15_000_000).optional(), path: z.string().trim().min(1).max(1000).optional() }),
    output: z.strictObject({ file: z.string(), version: z.number().int(), pages: z.number().int(), bytes: z.number().int() }),
    start: (_change, input) => incoming(input),
    work: async ({ file, content }) => ({ file, content, pages: await pagesOf(file, content) }),
    finish: (change, _input, _started, read) => addDocument(change, read.file, read.content, read.pages, "uploaded"),
  }),
  reading({
    name: "get_document",
    title: "Open a document",
    description: "One version of a kept document, as base64.",
    givenBy: "user",
    input: z.strictObject({ file: documentFile, version: z.number().int().positive().optional() }),
    output: z.strictObject({ file: z.string(), version: z.number().int(), content: z.string() }),
    handle: (db, input) => documentOf(db, input.file, input.version),
  }),
  changing({
    name: "restore_document",
    title: "Restore a document",
    description: "Take an earlier version of a document into use again, as a new version.",
    givenBy: "user",
    input: z.strictObject({ file: documentFile, version: z.number().int().positive() }),
    output: z.strictObject({ file: z.string(), version: z.number().int(), pages: z.number().int(), bytes: z.number().int() }),
    handle: (change, input) => restoreDocument(change, input.file, input.version),
  }),
  changing({
    name: "set_document_rule",
    title: "Set an upload rule",
    description: "Add a rule saying which document goes with an application and under which name, or replace the rule of the same id.",
    givenBy: "user",
    input: z.strictObject({
      id: z.string().trim().min(1).max(60),
      from: z.enum(["documents", "application"]).optional().describe("application: a file built for each job. Left out: an uploaded document."),
      file: perLanguageShape.describe("The document, or one per language as {en, de}."),
      name: perLanguageShape.describe("The file name the employer sees."),
      role_types: z.array(z.string()).optional().describe("Only for these role types; left out, for every job."),
      cover_letter: z.boolean().optional().describe("Only for a job that takes a cover letter."),
    }),
    output: documentListShape,
    before: factPlaces,
    handle: (change, input, { dataDir, env }) => {
      setRule(change, dataDir, env, input);
      return listDocuments(change.db);
    },
  }),
  changing({
    name: "remove_document_rule",
    title: "Remove an upload rule",
    description: "Remove a rule. The document it named is kept.",
    givenBy: "user",
    input: z.strictObject({ id: z.string().trim().min(1).max(60) }),
    output: documentListShape,
    before: factPlaces,
    handle: (change, input, { dataDir, env }) => {
      removeRule(change, dataDir, env, input.id);
      return listDocuments(change.db);
    },
  }),
  changing({
    name: "set_attachments",
    title: "Set the merged PDF",
    description: "Set the name of the merged PDF for a portal with one upload slot, and the order of the rules in it.",
    givenBy: "user",
    input: z.strictObject({ name: perLanguageShape, order: z.array(z.string()).min(1) }),
    output: documentListShape,
    before: factPlaces,
    handle: (change, input, { dataDir, env }) => {
      setAttachments(change, dataDir, env, input.name, input.order);
      return listDocuments(change.db);
    },
  }),
  changing({
    name: "export_documents",
    title: "Export documents",
    description: "Write documents.yml and the newest documents into a folder, by default over those of the user data directory. A file that is replaced is kept beside it.",
    givenBy: "user",
    input: z.strictObject({ folder: z.string().trim().min(1).max(1000).optional().describe("An absolute path; without one, the user data directory.") }),
    output: z.strictObject({ folder: z.string(), written: z.array(z.string()), backups: z.array(z.string()) }),
    before: factPlaces,
    handle: (change, input, { dataDir, env }) => exportDocuments(change, dataDir, env, input.folder),
  }),
  reading({
    name: "get_schedule",
    title: "Schedule",
    description: "The schedule that starts a harness headless to work a run: which harness, the days, the time, whether it is a dry run, and how the last start ended with its log.",
    givenBy: "user",
    input: z.strictObject({}),
    output: z.strictObject({ schedule: scheduleShape.nullable() }),
    handle: (_db, _input, places) => {
      const { dataDir, env } = factPlaces(places);
      return { schedule: readSchedule(dataDir, env) };
    },
  }),
  working({
    name: "set_schedule",
    title: "Set the schedule",
    description: "Have launchd start a harness headless on the chosen days at a time to work a run, replacing an earlier schedule of this kind. Hermes's schedule (otium schedule) is separate and left alone. A dry run submits nothing and is the default.",
    givenBy: "user",
    input: z.strictObject({
      harness: z.enum(HEADLESS_HARNESSES),
      days: z.array(z.enum(DAYS)).min(1),
      time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "time is HH:MM, this Mac's time."),
      dry_run: z.boolean().default(true),
    }),
    output: z.strictObject({ schedule: scheduleShape }),
    start: (_change, input, places) => {
      const { dataDir, env } = factPlaces(places);
      return { target: targetOf(input.harness, dataDir, env), days: input.days, time: input.time, dryRun: input.dry_run, was: readSchedule(dataDir, env) };
    },
    work: ({ target, days, time, dryRun }) => setSchedule(target, days, time, dryRun),
    finish: (change, _input, started, schedule: Schedule) => {
      appendEvent(change.db, { subject: { kind: "schedule", id: "core" }, kind: "schedule_set", who: change.who, reason: change.reason, change: { from: started.was ? describeSchedule(started.was) : null, to: describeSchedule(schedule) }, at: change.at });
      return { schedule };
    },
  }),
  working({
    name: "remove_schedule",
    title: "Remove the schedule",
    description: "Unload and delete the schedule that starts a harness headless. Hermes's schedule (otium schedule) is separate and left alone.",
    givenBy: "user",
    input: z.strictObject({}),
    output: z.strictObject({ removed: scheduleShape }),
    start: (_change, _input, places) => factPlaces(places),
    work: ({ dataDir, env }) => removeSchedule(dataDir, env),
    finish: (change, _input, _started, was: Schedule) => {
      appendEvent(change.db, { subject: { kind: "schedule", id: "core" }, kind: "schedule_removed", who: change.who, reason: change.reason, change: { from: describeSchedule(was), to: "none" }, at: change.at });
      return { removed: was };
    },
  }),
  reading({
    name: "list_harnesses",
    title: "Agents",
    description: "Each harness (Claude Code, Codex, OpenCode, Hermes): whether it is on this computer, whether Otium's plugin is in it, when it last gave a command and any browser tool of its own.",
    givenBy: "user",
    input: z.strictObject({}),
    output: z.strictObject({
      harnesses: z.array(z.strictObject({
        harness: z.enum(HARNESSES),
        label: z.string(),
        found: z.boolean(),
        command: z.string().nullable(),
        installable: z.boolean(),
        installed: z.boolean(),
        lastRun: z.strictObject({ at: z.string(), kind: z.string(), who: z.string() }).nullable(),
        ownBrowsers: z.array(z.string()),
        note: z.string(),
      })),
    }),
    handle: (db, _input, places) => ({ harnesses: listHarnesses(db, places.dataDir, factPlaces(places).env) }),
  }),
  working({
    name: "check_harness",
    title: "Check an agent's connection",
    description: "Ask Claude Code whether Otium's plugin connects to the service. Codex cannot be asked and says so.",
    givenBy: "user",
    input: z.strictObject({ harness: z.enum(PLUGIN_HARNESSES) }),
    output: z.strictObject({ harness: z.enum(PLUGIN_HARNESSES), connects: z.boolean().nullable(), said: z.string() }),
    start: (_change, input, places) => {
      const { dataDir, env } = factPlaces(places);
      return targetOf(input.harness, dataDir, env);
    },
    work: (target) => harnessConnects(target),
    finish: (_change, input, _target, result) => ({ harness: input.harness, ...result }),
  }),
  ...(["install_plugin", "remove_plugin"] as const).map((name) =>
    working({
      name,
      title: name === "install_plugin" ? "Install a plugin" : "Remove a plugin",
      description:
        name === "install_plugin"
          ? "Install Otium's skills and the service's address into Claude Code or Codex with the harness's own commands, or copy the skills for OpenCode and show the entry for its config, replacing an earlier install. The pipeline token is written nowhere."
          : "Take Otium's plugin out of Claude Code, Codex or OpenCode, and nothing else.",
      givenBy: "user",
      input: z.strictObject({ harness: z.enum(PLUGIN_HARNESSES) }),
      output: z.strictObject({ harness: z.enum(PLUGIN_HARNESSES), folder: z.string(), steps: z.array(z.string()), notes: z.array(z.string()) }),
      start: (change, input, places) => {
        const { dataDir, env } = factPlaces(places);
        return { target: targetOf(input.harness, dataDir, env), keepSkills: skillsStillUsed(change.db, input.harness, env, dataDir) };
      },
      work: ({ target, keepSkills }) => (name === "install_plugin" ? installPlugin(target) : removePlugin(target, keepSkills)),
      finish: (change, input, _started, result: Installed) => {
        appendEvent(change.db, { subject: { kind: "harness", id: input.harness }, kind: name === "install_plugin" ? "plugin_installed" : "plugin_removed", who: change.who, reason: change.reason, change: { from: null, to: result.folder }, at: change.at });
        return result;
      },
    }),
  ),
  working({
    name: "export_data",
    title: "Export everything",
    description: "Write every ledger entry, event and tracker row to a folder as JSON and CSV files. The folder must be new or empty; without one, a new folder under exports in the user data directory. No setting or secret is written.",
    givenBy: "both",
    input: z.strictObject({ folder: z.string().trim().min(1).max(1000).optional().describe("An absolute path.") }),
    output: z.strictObject({ folder: z.string(), files: z.array(z.string()), ledger: z.number(), events: z.number(), tracker: z.number() }),
    // The tracker creates its table, and takes in an old tracker.yml, on its own connection.
    ready: (places) => withTracker(places.dataDir, () => undefined),
    start: (change, input, places) => {
      const folder = input.folder ?? join(resolve(places.dataDir), "exports", change.at.replaceAll(":", "-"));
      checkFolder(folder);
      return { folder, tables: exportTables(change.db) };
    },
    work: async ({ folder, tables }) => {
      const files = writeExport(folder, tables);
      const [ledger, events, tracker] = tables.map((t) => t.rows.length) as [number, number, number];
      return { folder, files, ledger, events, tracker };
    },
    finish: (_change, _input, _started, result) => result,
  }),
  changing({
    name: "run_retention",
    title: "Delete old artefacts",
    description: "Delete what retention says is due: what finished jobs left on the way now, and agent logs, unsent drafts and unselected postings after 15 days. Sent documents and proof of submission stay. The pipeline does this by itself too.",
    givenBy: "user",
    input: z.strictObject({ reason }),
    output: retentionShape,
    before: (places) => artefactFolders(places),
    handle: (change, _input, folders) => sweep(change, folders),
  }),
  ...TASK_COMMANDS,
];
