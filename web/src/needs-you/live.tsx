// The live line of the running night and the Apply now button.

import { PlayIcon } from "lucide-react"
import { type LiveStatus } from "@/api"
import { PHASE_WORDS } from "@/pages/tonight"
import { Well } from "@/components/frame"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"

export function ApplyNowButton(props: { status: LiveStatus | null; busy: string | null; onApply: () => void }) {
  const state = props.status?.applyNow
  const { approved = 0, handedBack = 0 } = state?.pending ?? {}
  const waiting = approved + handedBack
  if (!state || (state.action === null && waiting === 0)) return null
  const label = state.action === "resume" ? "Resume run" : state.action === "continue" ? "Continue run" : waiting > 0 ? `Apply now (${waiting})` : "Apply now"
  return (
    <Button onClick={props.onApply} disabled={state.action === null || props.busy !== null} title={state.reason ?? undefined}>
      {props.busy === "apply-now" ? <Spinner data-icon="inline-start" /> : <PlayIcon data-icon="inline-start" />}
      {label}
    </Button>
  )
}

/** What the agent is doing right now (#102), refreshed with the queue. */
export function LiveLine({ status }: { status: LiveStatus | null }) {
  const run = status?.run
  if (!status || !run || run.status !== "running") {
    const reason = status?.applyNow.action === null && (status.applyNow.pending.approved + status.applyNow.pending.handedBack > 0) ? status.applyNow.reason : null
    return reason ? <p className="max-w-4xl text-sm text-muted-foreground">{reason}</p> : null
  }
  const job = status.applying[0]
  const counts = Object.entries(STATE_WORDS)
    .filter(([s]) => (status.counts[s] ?? 0) > 0)
    .map(([s, word]) => `${status.counts[s]} ${word}`)
    .join(" · ")
  return (
    <Well className="flex max-w-4xl flex-col gap-1 p-3 text-sm" aria-live="polite">
      <div className="flex flex-wrap items-center gap-2">
        <Spinner className="size-3.5 text-info" aria-hidden />
        <span className="font-medium">
          {job ? `Applying to ${[job.company, job.title].filter(Boolean).join(", ") || job.id}` : `${run.applyOnly ? "Apply-now run" : "Run"}: ${(PHASE_WORDS[run.phase] ?? run.phase).toLowerCase()}`}
        </span>
        {job?.handedBack ? <Badge variant="secondary">handed back</Badge> : null}
      </div>
      {job?.step || job?.page ? (
        <span className="truncate text-muted-foreground">{[job.step, job.page].filter(Boolean).join(" · ")}</span>
      ) : null}
      {counts ? <span className="text-muted-foreground">{counts}</span> : null}
    </Well>
  )
}

const STATE_WORDS: Record<string, string> = {
  submitted: "submitted",
  applying: "applying",
  released: "waiting",
  "needs-you": "need you",
  queued: "held for approval",
}
