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

const give = <T>(command: string, input: object = {}) => post<T>(`/api/core/commands/${command}`, input)

export const core = {
  needsYou: () => give<{ jobs: Waiting[] }>("list_needs_you"),
  decide: (command: "approve_job" | "skip_job" | "hand_back_job", jobId: string, note: string) => give(command, { job_id: jobId, ...(note.trim() ? { reason: note.trim() } : {}) }),
  applications: () => give<{ applications: Application[] }>("list_applications"),
  update: (jobId: string, changes: { status?: string; contacts?: string; notes?: string; follow_up?: string }) => give<{ job: Application }>("update_application", { job_id: jobId, ...changes }),
  add: (application: { company: string; role: string; url: string }) => give<{ job: Application }>("add_application", application),
  importLedger: () => give("import_ledger"),
}
