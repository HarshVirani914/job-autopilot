// The core's commands as the dashboard gives them: the same names, inputs and refusals as
// the CLI's and the agents'. Only the fields the dashboard shows are typed.

import { post } from "@/api"

export interface Paragraph {
  index: number
  heading: string
  text: string
}

export interface SourceState {
  key: string
  system: string
  board: string
  kind: "portal" | "company_board" | "agency_search" | "collected"
  state: "on" | "off" | "paused"
  why: string | null
  lastReadAt: string | null
  postings: number | null
  failures: number
  error: string | null
  removable: boolean
}

export interface BoardPreview {
  source: string
  listed: boolean
  postings: number
  sample: { title: string; location: string; url: string }[]
}

export type ShareKind = "portals" | "agency" | "company_boards"

export interface Share {
  kind: ShareKind
  share: number
  budget: number | null
}

export const PORTALS = ["linkedin", "xing", "stepstone", "indeed"] as const
export type Portal = (typeof PORTALS)[number]

export interface SavedSearch {
  id: string
  site: Portal
  keywords: string
  location: string
  on: boolean
}

export interface Reply {
  id: string
  receivedAt: string
  from: string
  class: "confirmation" | "rejection" | "interview-invite" | "other"
  job: string | null
  candidates: { id: string; company: string; role: string }[]
  outcome: "applied" | "noted" | "to_confirm" | "confirmed" | "dismissed"
}

export interface Application {
  id: string
  company: string
  role: string
  url: string
  status: string
  channel: "manual" | "autopilot"
  contacts: string
  notes: string
  followUp: string | null
  deadline: string | null
  /** Why it asks for attention now; only the list of applications says. */
  due?: ("follow_up" | "deadline" | "no_reply")[]
  addedAt: string
  updatedAt: string
}

export interface Waiting {
  job: Application
  stoppedAt: string
  why: string
  approval: "asked" | "given" | null
}

export interface BoardJob {
  id: string
  company: string
  role: string
  why: string | null
}

export interface Run {
  id: string
  status: "running" | "stopped" | "closed"
  dryRun: boolean
  paused: string | null
  leftOut: string[]
}

export interface Board {
  run: Run | null
  sourcing: string | null
  sources: { source: string; found: number; selected: number }[]
  stages: { stage: string; count: number; reached: number; jobs: BoardJob[] }[]
  /** jobId is null for an agent reading a portal, which `site` then names. */
  agents: { stage: string; agent: string; jobId: string | null; site?: string }[]
}

export interface Sourcing {
  state: string
  collection: string | null
  sources: number
  read: number
  errors: { system: string; board: string; error: string }[]
  found: number
  filtered: number
  known: number
  merged: number
  scored: number
  selected: number
  leftOut: number
  error: string | null
}

export interface Preflight {
  ok: boolean
  checks: { name: string; required: boolean; ok: boolean; detail: string | null; fix: string | null }[]
  leftOut: string[]
}

export interface Posting {
  id: string
  company: string
  title: string
  url: string
  outcome: string
  reason: string | null
  score: number | null
  jobId: string | null
}

export interface Event {
  kind: string
  who: string
  reason: string
  change: { from: string | null; to: string }
  at: string
}

export interface Match {
  percent: number
  band: "apply" | "ask" | "skip"
  mustHaves: { percent: number; weight: number; have: string[]; partially: string[]; missing: string[] }
  roleType: { percent: number; weight: number; type: string }
  angle: { percent: number; weight: number; angle: string | null }
  tolerance: number
  withinTolerance: boolean
}

export interface JobRecord {
  job: Application
  progress: { state: string; why: string | null; approval: "asked" | "given" | null } | null
  stages: { stage: string; tookIn: Record<string, unknown>; produced: Record<string, unknown>; at: string }[]
  events: Event[]
}

export interface FactLine {
  path: string
  version: number
  at: string
  who: string
  note: string
  fileDiffers: boolean
}

export interface FactDetail {
  path: string
  version: number
  at: string
  who: string
  note: string
  content: string
  changes: { kind: "same" | "added" | "removed"; text: string }[]
  versions: { version: number; at: string; who: string; note: string }[]
}

export type PerLanguage = string | { en?: string; de?: string }

export interface DocumentRule {
  id: string
  from: "documents" | "application"
  file: PerLanguage
  name: PerLanguage
  roleTypes: string[] | null
  coverLetter: boolean
}

export interface RuleInput {
  id: string
  from: "documents" | "application"
  file: PerLanguage
  name: PerLanguage
  role_types: string[]
  cover_letter: boolean
}

interface DocumentVersion {
  version: number
  at: string
  who: string
  bytes: number
  pages: number
}

export interface DocumentList {
  imported: boolean
  rules: DocumentRule[]
  attachments: { name: PerLanguage; order: string[] } | null
  files: (DocumentVersion & { file: string; versions: DocumentVersion[] })[]
  missing: { rule: string; file: string }[]
}

export interface ProvisionalItem {
  id: string
  kind: string
  for_app: string
  story: string | null
  en: string | null
  de: string | null
  sources: string[]
  critical: boolean
  proposed: string | null
}

export interface Answers {
  answers: { id: string; questions: string[]; answer: string }[]
  pending: { question: string; jobs: string[] }[]
}

export type RunCommand = "stop_run" | "resume_run" | "close_run"
export type JobCommand = "approve_job" | "skip_job" | "hand_back_job" | "retry_job"
export const DROP_CAUSES = ["other", "already_applied", "posting_closed", "no_way_to_apply", "duplicate"] as const

const give = <T>(command: string, input: object = {}) => post<T>(`/api/commands/${command}`, input)
const noted = (note: string) => (note.trim() ? { reason: note.trim() } : {})

export const core = {
  board: () => give<Board>("get_board"),
  status: () => give<{ run: Run | null; sourcing: Sourcing | null }>("get_status"),
  preflight: () => give<{ preflight: Preflight }>("preflight"),
  start: (dryRun: boolean) => give("start_run", { dry_run: dryRun }),
  run: (command: RunCommand) => give(command),
  job: (jobId: string) => give<JobRecord>("get_job", { job_id: jobId }),
  postings: () => give<{ postings: Posting[] }>("list_postings"),
  needsYou: () => give<{ jobs: Waiting[] }>("list_needs_you"),
  decide: (command: JobCommand, jobId: string, note: string) => give(command, { job_id: jobId, ...noted(note) }),
  drop: (jobId: string, cause: string, note: string) => give("drop_job", { job_id: jobId, cause, ...noted(note) }),
  letter: (jobId: string) => give<{ paragraphs: Paragraph[]; editable: boolean }>("get_letter", { job_id: jobId }),
  editLetter: (jobId: string, paragraphs: { index: number; text: string }[], approve: boolean) => give("edit_letter", { job_id: jobId, paragraphs, approve }),
  sources: () => give<{ sources: SourceState[]; shares: Share[] }>("list_sources"),
  setShares: (input: { preset?: "germany"; shares?: Partial<Record<ShareKind, number>>; budgets?: Partial<Record<ShareKind, number | null>> }) => give("set_shares", input),
  setSource: (source: string, on: boolean) => give("set_source", { source, on }),
  previewBoard: (url: string) => give<BoardPreview>("preview_board", { url }),
  addBoard: (url: string, company: string) => give("add_board", { url, ...(company.trim() ? { company } : {}) }),
  removeBoard: (source: string) => give("remove_board", { source }),
  searches: () => give<{ searches: SavedSearch[] }>("list_searches"),
  addSearch: (site: Portal, keywords: string, location: string) => give("add_search", { site, keywords, ...(location.trim() ? { location } : {}) }),
  setSearch: (search: string, on: boolean) => give("set_search", { search, on }),
  removeSearch: (search: string) => give("remove_search", { search }),
  replies: () => give<{ replies: Reply[]; mail: { requestedAt: string | null; readAt: string | null; error: string | null } }>("list_replies"),
  readReplies: () => give("read_replies"),
  settleReply: (replyId: string, jobId?: string) => give("settle_reply", { reply_id: replyId, ...(jobId ? { job_id: jobId } : {}) }),
  applications: () => give<{ applications: Application[] }>("list_applications"),
  update: (jobId: string, changes: { status?: string; contacts?: string; notes?: string; follow_up?: string; deadline?: string }) => give<{ job: Application }>("update_application", { job_id: jobId, ...changes }),
  add: (application: { company: string; role: string; url: string }) => give<{ job: Application }>("add_application", application),
  importLedger: () => give("import_ledger"),
  exportData: (folder: string) => give("export_data", { folder }),
  facts: () => give<{ facts: FactLine[] }>("list_facts"),
  fact: (path: string, version?: number) => give<FactDetail>("get_fact", { path, ...(version ? { version } : {}) }),
  importFacts: () => give<{ added: { path: string; version: number }[]; unchanged: number }>("import_facts"),
  saveFact: (path: string, content: string, basedOn: number, note: string) => give<FactDetail>("save_fact", { path, content, based_on: basedOn, ...(note ? { note } : {}) }),
  restoreFact: (path: string, version: number) => give<FactDetail>("restore_fact", { path, version }),
  exportFacts: () => give<{ folder: string; written: string[]; backups: string[] }>("export_facts"),
  documents: () => give<DocumentList>("list_documents"),
  importDocuments: () => give<{ added: string[]; skipped: { file: string; why: string }[] }>("import_documents"),
  uploadDocument: (file: string, content: string) => give<{ file: string; version: number }>("upload_document", { file, content }),
  document: (file: string, version: number) => give<{ content: string }>("get_document", { file, version }),
  restoreDocument: (file: string, version: number) => give("restore_document", { file, version }),
  setRule: (rule: RuleInput) => give("set_document_rule", rule),
  removeRule: (id: string) => give("remove_document_rule", { id }),
  setAttachments: (name: PerLanguage, order: string[]) => give("set_attachments", { name, order }),
  harnesses: () => give<{ harnesses: HarnessRow[] }>("list_harnesses"),
  installPlugin: (harness: string) => give<{ folder: string; steps: string[]; notes: string[] }>("install_plugin", { harness }),
  removePlugin: (harness: string) => give<{ folder: string; steps: string[]; notes: string[] }>("remove_plugin", { harness }),
  checkHarness: (harness: string) => give<{ connects: boolean | null; said: string }>("check_harness", { harness }),
  schedule: () => give<{ schedule: ScheduleRow | null }>("get_schedule"),
  setSchedule: (s: { harness: string; days: string[]; time: string; dry_run: boolean }) => give<{ schedule: ScheduleRow }>("set_schedule", s),
  removeSchedule: () => give("remove_schedule"),
  provisional: () => give<{ items: ProvisionalItem[] }>("list_provisional"),
  approveProvisional: (id: string, edits: { en?: string; de?: string }) => give<{ file: string }>("approve_provisional", { item_id: id, ...edits }),
  rejectProvisional: (id: string) => give("reject_provisional", { item_id: id }),
  answers: () => give<Answers>("list_answers"),
  saveAnswer: (question: string, answer: string, id: string) => give<{ id: string; created: boolean }>("save_answer", { question, answer, ...(id ? { id } : {}) }),
  jobDocuments: (jobId: string) => give<{ files: { file: string; bytes: number }[] }>("list_job_documents", { job_id: jobId }),
  jobDocument: (jobId: string, file: string) => give<{ content: string }>("get_job_document", { job_id: jobId, file }),
  exportDocuments: () => give<{ folder: string; written: string[]; backups: string[] }>("export_documents"),
}

export type HarnessRow = {
  harness: "claude" | "codex" | "opencode" | "hermes"
  label: string
  found: boolean
  command: string | null
  installable: boolean
  installed: boolean
  lastRun: { at: string; kind: string; who: string } | null
  ownBrowsers: string[]
  note: string
}

export type ScheduleRow = {
  harness: "claude" | "codex"
  days: string[]
  time: string
  dryRun: boolean
  wrapper: string
  lastStart: { at: string; ok: boolean; exit: number; log: string } | null
}
