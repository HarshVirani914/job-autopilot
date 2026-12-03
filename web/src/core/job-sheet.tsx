// One job in a side sheet: where it stands, what can be done with it, the path
// it took through the stages with what each took in and produced, and every event on it.

import { ChevronRightIcon } from "lucide-react"

import { NoticeAlert, clock } from "@/components/frame"
import { Timeline, TimelineContent, TimelineHeader, TimelineIndicator, TimelineItem, TimelineSeparator, TimelineTitle } from "@/components/reui/timeline"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Skeleton } from "@/components/ui/skeleton"
import { core, type Event, type JobRecord } from "@/core/api"
import { JobActions } from "@/core/job-actions"
import { JobDocuments } from "@/core/job-documents"
import { MatchBreakdown, matchOf } from "@/core/match"
import { PostingLink } from "@/core/posting-link"
import { stageWords } from "@/core/words"
import { usePoll } from "@/lib/use-poll"

export { stageWords }

const happened = (e: Event): string => `${stageWords(e.kind.replace(/^job_/, ""))}${e.change.from ? `: ${e.change.from} to ${e.change.to || "nothing"}` : `: ${e.change.to}`}`

export function JobDetail({ jobId }: { jobId: string }) {
  const record = usePoll<JobRecord>(() => core.job(jobId), 3000)
  if (!record.data) return record.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the job", text: record.error }} /> : <Skeleton className="h-40" />
  const { job, progress, stages, events } = record.data
  const match = matchOf(record.data)
  return (
    <div className="flex flex-col gap-5 text-sm">
      <div className="flex flex-col gap-1">
        <p className="text-base font-medium">{job.company}</p>
        <p className="text-muted-foreground">{job.role}</p>
        {progress ? <p>{stageWords(progress.state)}{progress.why ? `: ${progress.why}` : ""}</p> : null}
        <PostingLink url={job.url} />
      </div>
      <JobActions record={record.data} onDone={record.refresh} />
      {match ? <MatchBreakdown match={match} /> : null}
      <JobDocuments jobId={jobId} />
      <section className="flex flex-col gap-2">
        <h3 className="font-medium">Path</h3>
        <Timeline value={stages.length}>
          {stages.map((s, i) => (
            <TimelineItem key={`${s.stage}:${i}`} step={i + 1}>
              <TimelineHeader>
                <TimelineSeparator />
                <TimelineTitle className="flex justify-between gap-4">
                  {stageWords(s.stage)}
                  <span className="font-mono text-xs font-normal text-muted-foreground">{clock(s.at)}</span>
                </TimelineTitle>
                <TimelineIndicator />
              </TimelineHeader>
              <TimelineContent>
                <Passed tookIn={s.tookIn} produced={s.produced} />
              </TimelineContent>
            </TimelineItem>
          ))}
        </Timeline>
      </section>
      <section className="flex flex-col gap-2">
        <h3 className="font-medium">History</h3>
        <ol className="flex flex-col gap-3">
          {[...events].reverse().map((e, i) => (
            <li key={events.length - i} className="flex flex-col border-l-2 pl-3">
              <span>{happened(e)}</span>
              {e.reason !== "no reason given" ? <span className="text-muted-foreground">{e.reason}</span> : null}
              <span className="font-mono text-xs text-muted-foreground">{e.who}, {clock(e.at)}</span>
            </li>
          ))}
        </ol>
      </section>
    </div>
  )
}

const written = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value))

/** What a stage took in and produced, folded away until asked for. */
function Passed({ tookIn, produced }: { tookIn: Record<string, unknown>; produced: Record<string, unknown> }) {
  const parts = [["Took in", Object.entries(tookIn)], ["Produced", Object.entries(produced)]] as const
  if (parts.every(([, entries]) => entries.length === 0)) return null
  return (
    <Collapsible>
      <CollapsibleTrigger className="group/pass flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
        <ChevronRightIcon aria-hidden className="size-3 transition-transform group-data-[panel-open]/pass:rotate-90" />
        What went in and came out
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-2 pt-1">
        {parts.map(([title, entries]) =>
          entries.length === 0 ? null : (
            <dl key={title} className="flex flex-col gap-0.5 text-xs">
              <dt className="font-medium">{title}</dt>
              {entries.map(([name, value]) => (
                <dd key={name} className="break-all">
                  <span className="text-muted-foreground">{name}: </span>
                  {written(value)}
                </dd>
              ))}
            </dl>
          ),
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}
