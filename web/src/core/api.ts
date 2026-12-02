// The new core's commands as the dashboard gives them: the same names, inputs and refusals as
// the CLI's and the agents'. Only the fields the dashboard shows are typed.

import { post } from "@/api"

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

export interface Board {
  run: { id: string; status: "running" | "stopped" | "closed"; dryRun: boolean; paused: string | null } | null
  sourcing: string | null
  sources: { source: string; found: number; selected: number }[]
  stages: { stage: string; count: number; jobs: BoardJob[] }[]
  agents: { stage: string; agent: string; jobId: string }[]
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

export interface JobRecord {
  job: Application
  progress: { state: string; why: string | null } | null
  stages: { stage: string; at: string }[]
  events: Event[]
}

const give = <T>(command: string, input: object = {}) => post<T>(`/api/core/commands/${command}`, input)

export const core = {
  board: () => give<Board>("get_board"),
  job: (jobId: string) => give<JobRecord>("get_job", { job_id: jobId }),
  postings: () => give<{ postings: Posting[] }>("list_postings"),
  needsYou: () => give<{ jobs: Waiting[] }>("list_needs_you"),
  decide: (command: "approve_job" | "skip_job" | "hand_back_job", jobId: string, note: string) => give(command, { job_id: jobId, ...(note.trim() ? { reason: note.trim() } : {}) }),
  applications: () => give<{ applications: Application[] }>("list_applications"),
  update: (jobId: string, changes: { status?: string; contacts?: string; notes?: string; follow_up?: string }) => give<{ job: Application }>("update_application", { job_id: jobId, ...changes }),
  add: (application: { company: string; role: string; url: string }) => give<{ job: Application }>("add_application", application),
  importLedger: () => give("import_ledger"),
}
