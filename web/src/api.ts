// The dashboard server's JSON API beside the commands (src/review/server.ts): settings, keys,
// the model and mailbox checks and the portal accounts. Same origin only; every action sends a
// JSON body, which the server requires so other sites cannot act for the user.

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init)
  const body = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(body.error ?? `The review server answered ${res.status}.`)
  return body
}

export const post = <T>(path: string, body: unknown = {}) =>
  call<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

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

export const vault = {
  vault: () => call<VaultView>("/api/vault"),
  vaultAccounts: () => call<VaultAccounts>("/api/vault/accounts"),
  vaultLogin: (site: string) => post<VaultLogin>("/api/vault/login", { site }),
  vaultUpdate: (body: { site: string; email: string; password?: string }) =>
    post<{ site: string; email: string; passwordChanged: boolean }>("/api/vault/update", body),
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
}

export type SettingsChange = {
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
