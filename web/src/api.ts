// The review server's JSON API (src/review/server.ts). Same origin only; every action
// sends a JSON body, which the server requires so other sites cannot act for the user.

import type { UIMessage } from "ai"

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

const post = <T>(path: string, body: unknown = {}) =>
  call<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

// ---- the morning review (#25) ----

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

/** The address of one application PDF, opened in a new tab (read only, #106). */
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

export interface Schedule {
  time: string
  mode: RunMode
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

export type AgentKind = "hermes" | "claude" | "gemini" | "codex"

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
  agent: { kind: AgentKind; label: string }
}

export interface SettingsView {
  search: { path: string; titles: { en: string[]; de: string[] }; batchSize: number | null; error: string | null }
  pipeline: {
    path: string
    runWindow: { enabled: boolean; start: string; end: string }
    pacing: { minGapSeconds: number; maxGapSeconds: number }
    caps: Record<string, { views: number | null; applications: number | null }>
    maxRounds: number
    error: string | null
  }
  mail: { provider: string; address: string | null }
  model: { api: string | null; models: string[]; visionModels: string[] }
  agent: {
    kind: AgentKind
    label: string
    choices: { kind: AgentKind; label: string; note: string; installed: boolean }[]
    connected: boolean
    pipelineUrl: string | null
    browserUrl: string | null
    tokenFile: string | null
  }
}

export type SettingsChange = {
  agent?: AgentKind
  search?: { titles?: { en?: string[]; de?: string[] }; batchSize?: number }
  pipeline?: {
    runWindow?: { enabled?: boolean; start?: string; end?: string }
    pacing?: { minGapSeconds?: number; maxGapSeconds?: number }
    caps?: Record<string, { views?: number | null; applications?: number | null }>
    maxRounds?: number
  }
}

export const control = {
  tonight: () => call<TonightView>("/api/tonight"),
  runs: () => call<{ runs: RunLine[] }>("/api/runs"),
  start: (mode: RunMode) => post<{ mode: RunMode; pid: number }>("/api/run/start", { mode }),
  setSchedule: (s: Schedule | null) => post<{ schedule: Schedule | null; message: string }>("/api/schedule", s ?? { off: true }),
  settings: () => call<SettingsView>("/api/settings"),
  saveSettings: (change: SettingsChange) => post<SettingsView>("/api/settings", change),
}

// ---- the dashboard chat (v2): an agent on this Mac, or a model with an API key ----

export type ApiProvider = "lisa" | "anthropic" | "openai" | "google"
export type KeyProvider = Exclude<ApiProvider, "lisa">

export type ChatTarget = { via: "local"; agent: AgentKind; model: string | null } | { via: "api"; provider: ApiProvider; model: string }

export interface ChatView {
  messages: UIMessage[]
  target: ChatTarget
  busy: boolean
  /** The answer being written, while a turn runs. */
  partial: UIMessage | null
}

export interface ChatChoice {
  via: "local" | "api"
  id: string
  label: string
  ready: boolean
  note: string
  models: { id: string; label: string }[]
}

export interface KeysView {
  providers: { provider: KeyProvider; label: string; set: boolean }[]
}

export const chat = {
  view: () => call<ChatView>("/api/chat"),
  options: () => call<{ choices: ChatChoice[] }>("/api/chat/options"),
  stop: () => post<{ stopped: boolean }>("/api/chat/stop"),
  reset: () => post<ChatView>("/api/chat/new"),
  keys: () => call<KeysView>("/api/keys"),
  setKey: (provider: KeyProvider, key: string | null) => post<KeysView>("/api/keys", { provider, key }),
}
