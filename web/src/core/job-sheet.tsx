// One job of the new core in a side sheet: the path it took through the stages and every
// event on it.

import { core, type Event, type JobRecord } from "@/core/api"
import { PostingLink } from "@/core/posting-link"
import { NoticeAlert, clock } from "@/components/frame"
import { Skeleton } from "@/components/ui/skeleton"
import { usePoll } from "@/lib/use-poll"

export const stageWords = (stage: string): string => {
  const words = stage.replaceAll("_", " ")
  return words.charAt(0).toUpperCase() + words.slice(1)
}

const happened = (e: Event): string => `${stageWords(e.kind.replace(/^job_/, ""))}${e.change.from ? `: ${e.change.from} to ${e.change.to || "nothing"}` : `: ${e.change.to}`}`

export function JobDetail({ jobId }: { jobId: string }) {
  const record = usePoll<JobRecord>(() => core.job(jobId), 3000)
  if (!record.data) return record.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the job", text: record.error }} /> : <Skeleton className="h-40" />
  const { job, progress, stages, events } = record.data
  return (
    <div className="flex flex-col gap-5 text-sm">
      <div className="flex flex-col gap-1">
        <p className="text-base font-medium">{job.company}</p>
        <p className="text-muted-foreground">{job.role}</p>
        {progress ? <p>{stageWords(progress.state)}{progress.why ? `: ${progress.why}` : ""}</p> : null}
        <PostingLink url={job.url} />
      </div>
      <section className="flex flex-col gap-2">
        <h3 className="font-medium">Path</h3>
        <ol className="flex flex-col gap-1">
          {stages.map((s, i) => (
            <li key={`${s.stage}:${i}`} className="flex justify-between gap-4">
              <span>{stageWords(s.stage)}</span>
              <span className="font-mono text-xs text-muted-foreground">{clock(s.at)}</span>
            </li>
          ))}
        </ol>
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
