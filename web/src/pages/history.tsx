// History: every night as one thin line, its phases at their true length, with what it sent,
// what it handed back and what it cost; under it the selected night's full summary, the
// documents it wrote, and the employer replies read since.

import { useState } from "react"

import { control, type RunLine } from "@/api"
import { Frame, NoticeAlert, Well, clock } from "@/components/frame"
import { duration, stationStages } from "@/components/line-map"
import { DocumentsPage } from "@/morning/documents"
import { HistoryPage } from "@/morning/history"
import { SummaryPage } from "@/morning/summary"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { usePoll } from "@/lib/use-poll"
import { cn } from "@/lib/utils"

const PHASE_LABEL: Record<string, string> = {
  "warm-up": "Warm-up",
  discovery: "Discover",
  selection: "Select",
  tailoring: "Tailor",
  applying: "Apply",
  reporting: "Report",
}

export function HistoryNightsPage({ tab }: { tab?: string }) {
  const [picked, setPicked] = useState<string | undefined>(undefined)
  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">History</h1>
        <p className="max-w-prose text-sm text-muted-foreground">Every night: what it sent with proof, what it handed back, how long each phase took and what the model used.</p>
      </header>
      <Tabs defaultValue={tab && ["nights", "documents", "replies"].includes(tab) ? tab : "nights"}>
        <TabsList>
          <TabsTrigger value="nights">Nights</TabsTrigger>
          <TabsTrigger value="documents">Documents</TabsTrigger>
          <TabsTrigger value="replies">Replies</TabsTrigger>
        </TabsList>
        <TabsContent value="nights" className="mt-4 flex flex-col gap-6">
          <Nights picked={picked} onPick={setPicked} />
          <SummaryPage run={picked} controlled />
        </TabsContent>
        <TabsContent value="documents" className="mt-4">
          <DocumentsPage />
        </TabsContent>
        <TabsContent value="replies" className="mt-4">
          <HistoryPage />
        </TabsContent>
      </Tabs>
    </div>
  )
}

function Nights({ picked, onPick }: { picked: string | undefined; onPick: (id: string) => void }) {
  const runs = usePoll(control.runs, 30000)
  const [more, setMore] = useState(false)
  if (!runs.data) return runs.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the nights", text: runs.error }} /> : <Skeleton className="h-48" />
  const list = runs.data.runs
  if (list.length === 0) return <p className="text-sm text-muted-foreground">No night has run yet. Each one gets a line here.</p>
  const longest = Math.max(...list.map((r) => r.stages.reduce((s, x) => s + x.seconds, 0)), 1)
  const shown = more ? list : list.slice(0, 10)
  const selected = picked ?? list[0]?.id
  return (
    <Frame title="Nights" aside={<span className="font-mono text-xs">{list.length}</span>}>
      <Well className="flex flex-col p-2">
        <ol className="flex flex-col" aria-label="Pick a night to read its report below">
          {shown.map((r) => (
            <NightRow key={r.id} run={r} longest={longest} selected={r.id === selected} onPick={() => onPick(r.id)} />
          ))}
        </ol>
        {list.length > 10 ? (
          <button type="button" className="self-start px-2 py-1.5 text-sm text-muted-foreground underline hover:text-foreground" onClick={() => setMore((m) => !m)}>
            {more ? "Show the last 10" : `Show all ${list.length}`}
          </button>
        ) : null}
      </Well>
    </Frame>
  )
}

/** One night as a thin line: its five stations at their true length, then what it did and cost. */
function NightRow({ run, longest, selected, onPick }: { run: RunLine; longest: number; selected: boolean; onPick: () => void }) {
  const c = (s: string) => run.counts[s] ?? 0
  const perCall = run.usage.calls ? Math.round(run.usage.promptTokens / run.usage.calls / 1000) : null
  const stages = stationStages(run)
  return (
    <li>
      <button
        type="button"
        aria-pressed={selected}
        onClick={onPick}
        className={cn(
          "grid w-full grid-cols-[3.5rem_minmax(0,1fr)] items-center gap-x-4 gap-y-1.5 rounded-md px-2 py-2.5 text-left outline-none hover:bg-accent/50 focus-visible:ring-3 focus-visible:ring-ring/50 md:grid-cols-[3.5rem_9rem_minmax(0,1fr)_auto]",
          selected && "bg-accent",
        )}
      >
        <span className="font-mono text-sm">{String(run.number).padStart(3, "0")}</span>
        <span className="text-sm whitespace-nowrap">
          {clock(run.startedAt)}
          <span className="ml-2 text-xs text-muted-foreground">
            {run.dryRun ? "dry" : "live"}
            {run.applyOnly ? ", apply" : ""}
            {run.status !== "finished" ? `, ${run.status}` : ""}
          </span>
          {run.agents.length ? <span className="block text-xs text-muted-foreground">{run.agents.map((a) => a.label).join(", ")}</span> : null}
        </span>
        <span className="col-span-2 flex h-5 items-center md:col-span-1" role="img" aria-label={stages.map((s) => `${PHASE_LABEL[s.phase] ?? s.phase} ${duration(s.seconds)}`).join(", ")}>
          {stages.map((s, i) => (
            <span
              key={s.phase}
              title={`${PHASE_LABEL[s.phase] ?? s.phase}: ${duration(s.seconds)}`}
              className={cn("relative h-1.5 bg-line first:rounded-l-full last:rounded-r-full", i % 2 ? "opacity-70" : "", run.status !== "finished" && i === stages.length - 1 ? "opacity-40" : "")}
              style={{ width: `${Math.max(3, (s.seconds / longest) * 100)}%` }}
            >
              <span aria-hidden className="absolute top-1/2 -left-1 size-2.5 -translate-y-1/2 rounded-full border-2 border-foreground bg-well" />
            </span>
          ))}
        </span>
        <span className="col-span-2 flex items-center gap-4 font-mono text-xs whitespace-nowrap text-muted-foreground md:col-span-1 md:justify-end">
          <span className="text-success">{c("submitted")} sent</span>
          <span className={c("needs-you") ? "text-warning" : undefined}>{c("needs-you")} you</span>
          {c("failed") ? <span className="text-destructive">{c("failed")} failed</span> : null}
          <span>{run.minutes} min</span>
          {perCall !== null ? <span title={`${run.usage.calls} model calls`}>{perCall}k/call</span> : null}
        </span>
      </button>
    </li>
  )
}

