// The run summary: one night's counts, jobs and what needs you.

import { useCallback, useState, type ReactNode } from "react"
import { ScrollTextIcon } from "lucide-react"
import { morning, type SummaryJob, type SummaryView } from "@/api"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useLoad, LoadState, Nothing, Section, name, when, ExternalLink } from "@/morning/shared"

/** One night's summary. When `controlled`, the caller picks the night (`run`, or the latest) and the date chips are left out. */
export function SummaryPage({ run: picked, controlled = false }: { run?: string; controlled?: boolean } = {}) {
  const [own, setRun] = useState<string | undefined>(undefined)
  const run = picked ?? own
  const load = useCallback(() => morning.summary(run), [run])
  const { data, error } = useLoad<SummaryView>(load)
  const s = data?.summary ?? null
  return (
    <div className="flex flex-col gap-6">
      {!controlled && data && data.runs.length > 1 ? (
        <div className="flex flex-wrap gap-1" role="group" aria-label="Runs">
          {data.runs.slice(0, 7).map((r) => (
            <Button key={r.id} size="sm" variant={s?.run.id === r.id ? "secondary" : "ghost"} onClick={() => setRun(r.id)}>
              {when(r.startedAt)}
              {r.dryRun ? <Badge variant="outline">dry</Badge> : null}
            </Button>
          ))}
        </div>
      ) : null}
      <LoadState error={error} loading={data === null} />
      {data && !s ? <Nothing icon={ScrollTextIcon} title="No run yet" text="The summary of each night appears here once a run has started." /> : null}
      {s ? (
        <>
          <p className="text-sm text-muted-foreground">
            {s.run.dryRun ? "Dry run" : "Run"} {s.run.status} in phase {s.run.phase}
            {s.run.stopReason ? `: ${s.run.stopReason}` : ""}. Started {when(s.run.startedAt)}, {s.minutes} minutes,{" "}
            {s.usage.totalTokens.toLocaleString()} tokens in {s.usage.calls} model calls.
          </p>
          <Section title="Submitted" count={s.submitted.length}>
            <JobList
              jobs={s.submitted}
              empty="Nothing was submitted."
              detail={(j) => (
                <>
                  {j.url ? <ExternalLink href={j.url} /> : null}
                  <span className="text-muted-foreground">Proof: {j.proof.folder ?? "deleted after the confirmation email"}</span>
                </>
              )}
            />
          </Section>
          <Section title="Queued for you" count={s.queued.length}>
            <JobList jobs={s.queued} empty="Nothing was queued." detail={(j) => <span>{j.reason}</span>} />
          </Section>
          <Section title="Needs you" count={s.flagged.length}>
            <JobList
              jobs={s.flagged}
              empty="Nothing was flagged."
              detail={(j) => (
                <span>
                  {[j.kind, j.detail].filter(Boolean).join(": ")}
                  {j.questions.length ? ` (${j.questions.join("; ")})` : ""}
                </span>
              )}
            />
          </Section>
          <Section title="Errors" count={s.errors.length}>
            <JobList jobs={s.errors} empty="No errors." detail={(j) => <span>{j.error}</span>} />
          </Section>
          {s.mismatches.length > 0 ? (
            <Section title="Form values that differ from their source" count={s.mismatches.length}>
              <JobList
                jobs={s.mismatches}
                empty=""
                detail={(m) => (
                  <span>
                    {m.field}: wrote "{m.value}", {m.source} {m.ref} says "{m.resolved ?? ""}"
                  </span>
                )}
              />
            </Section>
          ) : null}
        </>
      ) : null}
    </div>
  )
}

function JobList<T extends SummaryJob>({ jobs, empty, detail }: { jobs: T[]; empty: string; detail: (j: T) => ReactNode }) {
  if (jobs.length === 0) return <p className="text-sm text-muted-foreground">{empty}</p>
  return (
    <ul className="flex flex-col divide-y rounded-lg border">
      {jobs.map((j, i) => (
        <li key={`${j.id}-${i}`} className="flex min-w-0 flex-col gap-1 p-3 text-sm">
          <span className="font-medium">{name(j)}</span>
          {detail(j)}
        </li>
      ))}
    </ul>
  )
}
