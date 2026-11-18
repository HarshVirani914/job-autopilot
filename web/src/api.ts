// The review server's JSON API (src/review/server.ts). Same origin only; every action
// sends a JSON body, which the server requires so other sites cannot act for Harsh.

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

const post = <T>(path: string) =>
  call<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })

export const api = {
  queue: () => call<Queue>("/api/queue"),
  resolve: (id: string) => post<ResolveResult>(`/api/jobs/${encodeURIComponent(id)}/resolve`),
  done: (id: string) => post<{ state: string; url: string | null }>(`/api/jobs/${encodeURIComponent(id)}/done`),
  stop: () => post<{ run: Run }>("/api/stop"),
  screenshot: (id: string) => `/api/jobs/${encodeURIComponent(id)}/screenshot`,
}
