// History: every night as one thin line, its phases at their true length, with what it sent,
// what it handed back and what it cost; under it the selected night's full summary, the
// documents it wrote, and the employer replies read since.

import { useState } from "react"

import { control, type RunLine } from "@/api"
import { Frame, NoticeAlert, PageHeader, Well, clock } from "@/components/frame"
import { DocumentsPage } from "@/morning/documents"
import { HistoryPage } from "@/morning/history"
import { SummaryPage } from "@/morning/summary"
import { Skeleton } from "@/components/ui/skeleton"
import { usePoll } from "@/lib/use-poll"
import { cn } from "@/lib/utils"

const PAGES: Record<string, { title: string; about: string }> = {
  nights: { title: "Nights", about: "One row per night: what it sent, what it handed back to you and how long it took. Pick a night to read its report." },
  documents: { title: "Documents", about: "The CV and cover letter written for each job, as they were sent." },
  replies: { title: "Employer replies", about: "Mail from employers the agent read after you applied: rejections, invitations and questions." },
}

export function HistoryNightsPage({ tab }: { tab?: string }) {
  const [picked, setPicked] = useState<string | undefined>(undefined)
  const kind = tab && PAGES[tab] ? tab : "nights"
  const page = PAGES[kind]!
  return (
    <div className="flex flex-col gap-5">
      <PageHeader title={page.title}>{page.about}</PageHeader>
      {kind === "nights" ? (
        <>
          <Nights picked={picked} onPick={setPicked} />
          <SummaryPage run={picked} controlled />
        </>
      ) : null}
      {kind === "documents" ? <DocumentsPage /> : null}
      {kind === "replies" ? <HistoryPage /> : null}
    </div>
  )
}

function Nights({ picked, onPick }: { picked: string | undefined; onPick: (id: string) => void }) {
  const runs = usePoll(control.runs, 30000)
  const [more, setMore] = useState(false)
  if (!runs.data) return runs.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the nights", text: runs.error }} /> : <Skeleton className="h-48" />
  const list = runs.data.runs
  if (list.length === 0) return <p className="text-sm text-muted-foreground">No night has run yet. Each one gets a row here.</p>
  const shown = more ? list : list.slice(0, 10)
  const selected = picked ?? list[0]?.id
  const open = list.find((r) => r.id === selected)
  return (
    <>
      <Frame title="All nights" aside={<span className="font-mono text-xs">{list.length}</span>}>
        <Well className="flex flex-col p-2">
          <ol className="flex flex-col" aria-label="Pick a night to read its report below">
            {shown.map((r) => (
              <NightRow key={r.id} run={r} selected={r.id === selected} onPick={() => onPick(r.id)} />
            ))}
          </ol>
          {list.length > 10 ? (
            <button type="button" className="self-start px-2 py-1.5 text-sm text-muted-foreground underline hover:text-foreground" onClick={() => setMore((m) => !m)}>
              {more ? "Show the last 10" : `Show all ${list.length}`}
            </button>
          ) : null}
        </Well>
      </Frame>
      {open ? <h2 className="-mb-2 text-lg font-semibold">Report for night {open.number}, {clock(open.startedAt)}</h2> : null}
    </>
  )
}

/** One night as one plain row: when it ran, its result in words, how long it took. */
function NightRow({ run, selected, onPick }: { run: RunLine; selected: boolean; onPick: () => void }) {
  const c = (s: string) => run.counts[s] ?? 0
  const kind = `${run.dryRun ? "Dry" : "Live"}${run.applyOnly ? ", apply only" : ""}${run.status !== "finished" ? `, ${run.status}` : ""}`
  return (
    <li>
      <button
        type="button"
        aria-pressed={selected}
        onClick={onPick}
        className={cn(
          "grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 rounded-md px-3 py-2.5 text-left outline-none hover:bg-accent/50 focus-visible:ring-3 focus-visible:ring-ring/50 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_5rem]",
          selected && "bg-accent",
        )}
      >
        <span className="min-w-0 text-sm">
          <span className="font-medium">Night {run.number}</span>
          <span className="ml-2 text-muted-foreground">{clock(run.startedAt)} · {kind}</span>
        </span>
        <span className="order-3 col-span-2 flex flex-wrap gap-x-4 text-sm md:order-none md:col-span-1">
          <span className={c("submitted") ? "text-success" : "text-muted-foreground"}>{c("submitted")} sent</span>
          <span className={c("needs-you") ? "text-warning" : "text-muted-foreground"}>{c("needs-you")} need you</span>
          {c("failed") ? <span className="text-destructive">{c("failed")} failed</span> : null}
        </span>
        <span className="text-right font-mono text-xs text-muted-foreground">{run.minutes} min</span>
      </button>
    </li>
  )
}
