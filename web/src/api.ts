// The review server's JSON API (src/review/server.ts). Same origin only; every action
// sends a JSON body, which the server requires so other sites cannot act for the user.

export interface Flag {
  kind: string | null
  detail: string | null
  questions: string[]
  url: string | null
  at: string | null
  hasScreenshot: boolean
}

export interface QueueItem {
  id: string
  title: string | null
  company: string | null
  location: string | null
  status: "needs-you" | "refilling"
  reason: string | null
  flag: Flag | null
  applyUrl: string | null
  heldSince: string | null
  updatedAt: string
}

export interface Run {
  id: string
  dryRun: boolean
  applyOnly: boolean
  phase: string
  status: "running" | "stopped" | "finished"
  stopReason: string | null
}

export interface Queue {
  run: Run | null
  held: string | null
  novncUrl: string
  items: QueueItem[]
}

export interface ResolveResult {
  outcome: "live-tab" | "refill" | "held"
  detail: string
  novncUrl: string
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init)
  const body = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(body.error ?? `The review server answered ${res.status}.`)
  return body
}

export const post = <T>(path: string, body: unknown = {}) =>
  call<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

// ---- the morning review ----

export interface SummaryJob {
  id: string
  company: string | null
  title: string | null
  folder: string | null
}

export interface RunSummary {
  run: Run & { startedAt: string; updatedAt: string }
  at: string
  minutes: number
  counts: Record<string, number>
  submitted: (SummaryJob & { url: string | null; at: string | null; proof: { folder: string | null; screenshot: string | null; page: string | null } })[]
  queued: (SummaryJob & { reason: string | null })[]
  flagged: (SummaryJob & { kind: string | null; detail: string | null; questions: string[]; url: string | null })[]
  errors: (SummaryJob & { error: string })[]
  mismatches: (SummaryJob & { field: string; value: string; resolved: string | null; source: string; ref: string })[]
  usage: { calls: number; promptTokens: number; completionTokens: number; totalTokens: number }
}

export interface SummaryView {
  runs: { id: string; startedAt: string; status: Run["status"]; dryRun: boolean }[]
  summary: RunSummary | null
}

export interface ProvisionalItem {
  id: string
  kind: string
  forApp: string | null
  story: string | null
  en: string | null
  de: string | null
  sources: string[]
  critical: boolean
  reasons: string[]
  proposed: string | null
}

export interface QueuedJob {
  id: string
  runId: string
  dryRun: boolean
  queuedAt: string
  company: string | null
  title: string | null
  location: string | null
  score: number | null
  reason: string | null
  folder: string | null
  applyUrl: string | null
  decision: "approved" | "skipped" | null
  decidedAt: string | null
  releasedInRun: string | null
  releasedAt: string | null
}

export interface AnswersView {
  path: string
  entries: { id: string; questions: string[]; answer: string }[]
  pending: { question: string; jobs: { id: string; company: string | null; title: string | null }[] }[]
  error: string | null
}

export interface HistoryView {
  tracker: Record<string, string>[]
  trackerError: string | null
  statuses: string[]
  replies: { id: string; receivedAt: string; from: string; class: string; company: string | null; role: string | null; needsReview: boolean }[]
  provisional: { itemId: string; decision: string; edited: boolean; ok: boolean; at: string }[]
}

export interface VaultView {
  command: string
  location: string
  note: string
}

export interface VaultAccounts {
  location: string
  fixed: { email: string; created: string } | null
  sites: { site: string; email: string; created: string; confirmed: string | null }[]
}

export interface VaultLogin {
  site: string
  email: string
  password: string
}

export interface DocumentFile {
  name: string
  label: string
  bytes: number
  modifiedAt: string
}

export interface DocumentItem {
  id: string
  company: string | null
  title: string | null
  state: string
  reason: string | null
  score: number | null
  folder: string | null
  files: DocumentFile[]
}

export interface DocumentsView {
  runs: { id: string; startedAt: string; status: string; dryRun: boolean; applyOnly: boolean }[]
  runId: string | null
  items: DocumentItem[]
}

/** The address of one application PDF, opened in a new tab (read only). */
export const documentUrl = (runId: string, jobId: string, file: string) =>
  `/api/documents/${encodeURIComponent(jobId)}/${encodeURIComponent(file)}?run=${encodeURIComponent(runId)}`

export const morning = {
  summary: (run?: string) => call<SummaryView>(run ? `/api/summary?run=${encodeURIComponent(run)}` : "/api/summary"),
  documents: (run?: string) => call<DocumentsView>(run ? `/api/documents?run=${encodeURIComponent(run)}` : "/api/documents"),
  provisional: () => call<{ items: ProvisionalItem[] }>("/api/provisional"),
  decideProvisional: (id: string, body: { action: "approve" | "reject"; en?: string; de?: string }) =>
    post<{ output: string }>(`/api/provisional/${encodeURIComponent(id)}`, body),
  queued: () => call<{ items: QueuedJob[] }>("/api/queued"),
  decideQueued: (id: string, decision: "approve" | "skip") => post<{ item: QueuedJob }>(`/api/queued/${encodeURIComponent(id)}/${decision}`),
  answers: () => call<AnswersView>("/api/answers"),
  saveAnswer: (body: { question: string; answer: string; id?: string }) => post<{ id: string; created: boolean }>("/api/answers", body),
  history: () => call<HistoryView>("/api/history"),
  setTrackerStatus: (folder: string, status: string) => post<HistoryView>("/api/history/status", { folder, status }),
  vault: () => call<VaultView>("/api/vault"),
  vaultAccounts: () => call<VaultAccounts>("/api/vault/accounts"),
  vaultLogin: (site: string) => post<VaultLogin>("/api/vault/login", { site }),
  vaultUpdate: (body: { site: string; email: string; password?: string }) =>
    post<{ site: string; email: string; passwordChanged: boolean }>("/api/vault/update", body),
}

export interface ApplyNowState {
  action: "apply" | "resume" | "continue" | null
  reason: string | null
  pending: { approved: number; handedBack: number }
  hermesRunning: boolean
}

export interface LiveStatus {
  run: { id: string; phase: string; status: Run["status"]; dryRun: boolean; applyOnly: boolean; stopReason: string | null } | null
  counts: Record<string, number>
  applying: { id: string; company: string | null; title: string | null; page: string | null; step: string | null; at: string | null; handedBack: boolean }[]
  applyNow: ApplyNowState
}

export const api = {
  queue: () => call<Queue>("/api/queue"),
  status: () => call<LiveStatus>("/api/status"),
  applyNow: () => post<{ action: "apply" | "resume" | "continue"; pid: number; status: LiveStatus }>("/api/apply-now"),
  resolve: (id: string) => post<ResolveResult>(`/api/jobs/${encodeURIComponent(id)}/resolve`),
  done: (id: string, note?: string) =>
    post<{ state: string; url: string | null; waits: boolean; next: "this-run" | "next-run" | "none" }>(`/api/jobs/${encodeURIComponent(id)}/done`, note ? { note } : {}),
  remove: (id: string) => post<{ state: "skipped" }>(`/api/jobs/${encodeURIComponent(id)}/remove`),
  stop: () => post<{ run: Run }>("/api/stop"),
  screenshot: (id: string) => `/api/jobs/${encodeURIComponent(id)}/screenshot`,
}

// ---- the control centre (v2): Tonight, History, run start, schedule and settings ----

export type RunMode = "dry" | "live"

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const
export type Weekday = (typeof WEEKDAYS)[number]

export interface Schedule {
  time: string
  mode: RunMode
  /** The weekdays a run starts on; all seven for every day. */
  days: Weekday[]
}

export interface Stage {
  phase: string
  startedAt: string
  seconds: number
}

export interface RunLine {
  id: string
  number: number
  startedAt: string
  status: Run["status"]
  phase: string
  dryRun: boolean
  applyOnly: boolean
  stopReason: string | null
  minutes: number
  counts: Record<string, number>
  stages: Stage[]
  usage: { calls: number; promptTokens: number; completionTokens: number; totalTokens: number }
  /** Every agent that called the pipeline in this run, last heard from first. */
  agents: AgentSeen[]
}

export type AgentKind = "hermes" | "claude" | "antigravity" | "codex"

export interface AgentSeen {
  name: string
  label: string
  lastSeen: string
  calls: number
}

export interface Slot {
  id: string
  company: string | null
  title: string | null
  state: string
  updatedAt: string
}

export interface TonightView {
  run: RunLine | null
  capacity: number
  slots: Slot[]
  schedule: Schedule | null
  nextAt: string | null
  canStart: { ok: boolean; reason: string | null }
  applyNow: ApplyNowState
  /** A run was started and is fetching the newest postings first. */
  preparing: boolean
  agent: { kind: AgentKind; label: string }
  /** What the login preflight (otium login) last found, per job board. */
  boards: { site: string; status: "logged-in" | "logged-out" | "checkpoint" | null; checkedAt: string | null; stale: boolean }[]
}

export interface SettingsView {
  search: {
    path: string
    titles: { en: string[]; de: string[] }
    exclusions: string[]
    locations: { inside: string[]; remoteOpenTo: string[] }
    freshnessDays: number | null
    germanMaxLevel: string | null
    batchSize: number | null
    /** A job scoring at least this is selected while discovery still reads; null selects only at the end. */
    earlySelectScore: number | null
    routeBoardJobs: boolean
    discoveryBudgetMinutes: number | null
    boards: { sites: string[]; keywords: string[]; location: string; postedWithinDays: number }
    error: string | null
  }
  pipeline: {
    path: string
    pacing: { minGapSeconds: number; maxGapSeconds: number }
    caps: Record<string, { views: number | null; searches: number | null; applications: number | null }>
    maxRounds: number
    timezone: string
    notifications: { silent: boolean; quietHours: { enabled: boolean; start: string; end: string }; silentNow: boolean }
    error: string | null
  }
  mail: { provider: string; address: string | null; reserve: string | null; imapHost: string | null; imapUser: string | null; imapPort: number; mailflareUrl: string | null }
  model: { api: string | null; models: string[]; visionModels: string[] }
  agent: {
    kind: AgentKind
    label: string
    choices: { kind: AgentKind; label: string; note: string; installed: boolean }[]
    connected: boolean
    pipelineUrl: string | null
    browserUrl: string | null
    /** The Keychain item that keeps the pipeline token that lasts. */
    tokenKeychain: string
    /** The user's model and effort for Claude Code or Codex (empty: the agent's own default). */
    model: string
    effort: string
    /** What that agent offers; null for the others, whose model comes from elsewhere. */
    options: { models: string[]; efforts: string[] } | null
  }
}

export type SettingsChange = {
  agent?: AgentKind
  /** The model and effort for Claude Code or Codex; an empty string keeps the agent's own default. */
  agentModel?: string
  agentEffort?: string
  search?: {
    titles?: { en?: string[]; de?: string[] }
    exclusions?: string[]
    locations?: { inside?: string[]; remoteOpenTo?: string[] }
    freshnessDays?: number
    germanMaxLevel?: string
    batchSize?: number
    earlySelectScore?: number | null
    routeBoardJobs?: boolean
    discoveryBudgetMinutes?: number
    boards?: { sites?: string[]; keywords?: string[]; location?: string; postedWithinDays?: number }
  }
  pipeline?: {
    pacing?: { minGapSeconds?: number; maxGapSeconds?: number }
    caps?: Record<string, { views?: number | null; searches?: number | null; applications?: number | null }>
    maxRounds?: number
    timezone?: string
    notifications?: { silent?: boolean; quietHours?: { enabled?: boolean; start?: string; end?: string } }
  }
}

export interface ModelChange {
  api?: string
  models?: string[]
  visionModels?: string[]
  /** Written to the Keychain, never read back. */
  key?: string
}

export interface MailChange {
  provider?: "imap" | "mailflare" | "none"
  imapHost?: string
  imapUser?: string
  imapPort?: number
  mailflareUrl?: string
  address?: string
  reserve?: string
}

/** Keep going: run after run with pauses until stopped (src/review/loop.ts). */
export interface LoopView {
  enabled: boolean
  pauseMinMinutes: number
  pauseMaxMinutes: number
  nextAt: string | null
  note: string | null
  runsStarted: number
  emptyRuns: number
}

/** How a setting is entered and what it accepts (src/settings/definitions.ts). */
export type SettingKind =
  | { type: "terms" }
  | { type: "int"; min?: number; max?: number; nullable?: boolean }
  | { type: "number"; min?: number; max?: number; nullable?: boolean }
  | { type: "bool" }
  | { type: "text"; placeholder?: string }
  | { type: "email"; nullable?: boolean }
  | { type: "choice"; options: string[] }
  | { type: "clock" }
  | { type: "json" }

export interface SettingItem {
  key: string
  label: string
  help: string
  kind: SettingKind
  value: unknown
  default: unknown
  isSet: boolean
  restart: boolean
  updatedAt: string | null
}

export interface SettingChange {
  key: string
  label: string
  from: unknown
  to: unknown
  restart: boolean
}

export interface SettingProblem {
  key: string
  message: string
}

export interface SettingsEdit {
  set: Record<string, unknown>
  reset: string[]
}

export interface SettingHistoryEntry {
  id: number
  key: string
  label: string
  from: unknown
  to: unknown
  at: string
  by: string
}

export interface SecretView {
  id: string
  label: string
  about: string
  status: "stored" | "missing"
  /** The user types it in; otherwise Otium or a script makes it. */
  typed: boolean
  rotatable: boolean
}

export const control = {
  secretsStatus: () => call<{ secrets: SecretView[] }>("/api/secrets"),
  setSecret: (id: string, value: string) => post<{ message: string }>("/api/secrets/set", { id, value }),
  deleteSecret: (id: string) => post<{ message: string }>("/api/secrets/delete", { id }),
  rotateSecret: (id: string) => post<{ message: string }>("/api/secrets/rotate", { id }),
  settingsAll: () => call<{ topics: { name: string; settings: SettingItem[] }[] }>("/api/settings/all"),
  previewSettings: (edit: SettingsEdit) => post<{ changes: SettingChange[]; problems: SettingProblem[]; restart: boolean }>("/api/settings/preview", edit),
  applySettings: (edit: SettingsEdit) => post<{ changes: SettingChange[]; restart: boolean }>("/api/settings/apply", edit),
  settingsHistory: () => call<{ entries: SettingHistoryEntry[] }>("/api/settings/history"),
  loop: () => call<LoopView>("/api/loop"),
  setLoop: (change: { enabled?: boolean; pauseMinMinutes?: number; pauseMaxMinutes?: number }) => post<LoopView>("/api/loop", change),
  tonight: () => call<TonightView>("/api/tonight"),
  runs: () => call<{ runs: RunLine[] }>("/api/runs"),
  start: (mode: RunMode) => post<{ mode: RunMode; pid: number }>("/api/run/start", { mode }),
  setSchedule: (s: Schedule | null) => post<{ schedule: Schedule | null; message: string }>("/api/schedule", s ?? { off: true }),
  settings: () => call<SettingsView>("/api/settings"),
  modelContext: () => call<{ warning: string | null }>("/api/settings/context"),
  saveSettings: (change: SettingsChange) => post<SettingsView>("/api/settings", change),
  secrets: () => call<{ modelKey: boolean; imapPassword: boolean; mailflareKey: boolean }>("/api/settings/secrets"),
  saveModel: (change: ModelChange) => post<SettingsView>("/api/settings/model", change),
  saveMail: (change: MailChange) => post<SettingsView>("/api/settings/mail", change),
  listModels: (api: string, key?: string) => post<{ ok: boolean; models: string[]; error: string | null }>("/api/model/list", { api, ...(key ? { key } : {}) }),
  testModel: (api: string, model: string, key?: string) => post<{ ok: boolean; ms: number | null; error: string | null; warning: string | null }>("/api/model/test", { api, model, ...(key ? { key } : {}) }),
  testMail: () => post<{ ok: boolean; error: string | null }>("/api/mail/test"),
}
