// Live run, the dashboard's home: the newest run of the new core as a live graph of sources
// and stages, or as columns of jobs, with what each agent is doing now and the run's controls.
// Open a stage for its jobs and a job for its path, history and decisions.

import { useCallback, useState } from "react"
import { ArrowLeftIcon, ColumnsIcon, WorkflowIcon } from "lucide-react"

import { core, type Board, type BoardJob } from "@/core/api"
import { RunGraph } from "@/core/graph"
import { JobDetail, stageWords } from "@/core/job-sheet"
import { PostingLink } from "@/core/posting-link"
import { RunControls } from "@/core/run-controls"
import { NoticeAlert, PageHeader } from "@/components/frame"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { usePoll } from "@/lib/use-poll"

const POSTING_STAGES = ["sourced", "scored"]
const VIEW_KEY = "otium.workflow.view"
type View = "graph" | "columns"
type Open = { stage: string | null; jobId: string | null }
const CLOSED: Open = { stage: null, jobId: null }

/** The view last chosen, else columns on a phone, where the whole graph is too small to read. */
function firstView(): View {
  const chosen = localStorage.getItem(VIEW_KEY)
  if (chosen === "graph" || chosen === "columns") return chosen
  return window.innerWidth < 768 ? "columns" : "graph"
}

export function WorkflowPage() {
  const board = usePoll(core.board, 2000)
  const [view, setView] = useState<View>(firstView)
  const [open, setOpen] = useState<Open>(CLOSED)
  const openStage = useCallback((stage: string) => setOpen({ stage, jobId: null }), [])
  const data = board.data

  const choose = (next: string) => {
    if (next !== "graph" && next !== "columns") return
    localStorage.setItem(VIEW_KEY, next)
    setView(next)
  }

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title="Live run">{data ? runLine(data) : "Loading the run"}</PageHeader>
        <ToggleGroup variant="outline" value={[view]} onValueChange={(v: string[]) => v[0] && choose(v[0])} aria-label="How to show the run">
          <ToggleGroupItem value="graph">
            <WorkflowIcon data-icon="inline-start" />
            Graph
          </ToggleGroupItem>
          <ToggleGroupItem value="columns">
            <ColumnsIcon data-icon="inline-start" />
            Columns
          </ToggleGroupItem>
        </ToggleGroup>
      </div>
      {board.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the run", text: board.error }} /> : null}
      {!data && !board.error ? <Skeleton className="h-96" /> : null}
      {data ? <RunControls run={data.run} onChanged={board.refresh} /> : null}
      {data && data.agents.length > 0 ? <AgentsNow board={data} onJob={(jobId) => setOpen({ stage: null, jobId })} /> : null}
      {data && !data.run ? (
        <Empty className="flex-none border">
          <EmptyHeader>
            <EmptyTitle>The new core has not run yet</EmptyTitle>
            <EmptyDescription>
              Start a run here or from your agent. The current pipeline's run is on <a href="#run">Run</a>.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : null}
      {data?.run && view === "graph" ? <RunGraph board={data} onOpen={openStage} /> : null}
      {data?.run && view === "columns" ? <Columns board={data} onJob={(jobId) => setOpen({ stage: null, jobId })} onPostings={openStage} /> : null}
      <Sheet open={open.stage !== null || open.jobId !== null} onOpenChange={(o) => !o && setOpen(CLOSED)}>
        <SheetContent className="w-full gap-0 sm:max-w-lg">
          <SheetHeader>
            <SheetTitle>{open.jobId ? "Job" : stageWords(open.stage ?? "")}</SheetTitle>
            <SheetDescription>{open.jobId ? "Its path and history" : "What stands at this stage"}</SheetDescription>
          </SheetHeader>
          <div className="flex flex-col gap-4 overflow-y-auto px-4 pb-6">
            {open.jobId && open.stage ? (
              <Button variant="ghost" size="sm" className="self-start" onClick={() => setOpen({ stage: open.stage, jobId: null })}>
                <ArrowLeftIcon data-icon="inline-start" />
                Back to {stageWords(open.stage).toLowerCase()}
              </Button>
            ) : null}
            {open.jobId ? <JobDetail key={open.jobId} jobId={open.jobId} /> : null}
            {!open.jobId && open.stage && POSTING_STAGES.includes(open.stage) ? <Postings scoredOnly={open.stage === "scored"} /> : null}
            {!open.jobId && open.stage && !POSTING_STAGES.includes(open.stage) ? (
              <JobList jobs={data?.stages.find((s) => s.stage === open.stage)?.jobs ?? []} agents={data?.agents ?? []} onJob={(jobId) => setOpen({ stage: open.stage, jobId })} />
            ) : null}
          </div>
        </SheetContent>
      </Sheet>
    </div>
  )
}

function runLine(board: Board): string {
  const run = board.run
  if (!run) return "No run yet."
  const kind = run.dryRun ? "Dry run" : "Run"
  if (run.paused) return `${kind} ${run.id.slice(4)} paused: ${run.paused}.`
  const sourcing = run.status === "running" && board.sourcing === "sourcing" ? ", reading the sources" : ""
  return `${kind} ${run.id.slice(4)} ${run.status}${sourcing}.`
}

function AgentsNow({ board, onJob }: { board: Board; onJob: (id: string) => void }) {
  const jobs = new Map(board.stages.flatMap((s) => s.jobs.map((j) => [j.id, j] as const)))
  return (
    <ul aria-label="What the agents are doing now" className="flex flex-wrap gap-2">
      {board.agents.map((a) => {
        const job = a.jobId ? jobs.get(a.jobId) : undefined
        const what = job ? `${job.company}, ${job.role}` : (a.jobId ?? `reading ${stageWords(a.site ?? "")}`)
        return (
          <li key={`${a.agent}:${a.jobId ?? a.site}`}>
            <button type="button" onClick={() => (a.jobId ? onJob(a.jobId) : (window.location.hash = "sources"))} className="flex items-center gap-2 rounded-full border bg-card px-3 py-1 text-xs hover:border-ring focus-visible:outline-2 focus-visible:outline-ring">
              <span aria-hidden className="size-2 shrink-0 animate-pulse rounded-full bg-info motion-reduce:animate-none" />
              <span className="font-medium">{a.agent}</span>
              <span className="text-muted-foreground">{a.jobId ? `${stageWords(a.stage).toLowerCase()}: ` : ""}{what}</span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

function Columns({ board, onJob, onPostings }: { board: Board; onJob: (id: string) => void; onPostings: (stage: string) => void }) {
  return (
    <div className="flex min-w-0 gap-3 overflow-x-auto pb-2">
      {board.stages.map((s) => {
        const agents = [...new Set(board.agents.filter((a) => a.stage === s.stage).map((a) => a.agent))]
        return (
          <section key={s.stage} aria-label={stageWords(s.stage)} className="flex w-60 shrink-0 flex-col gap-2 rounded-lg border bg-card p-3">
            <h2 className="flex justify-between text-sm font-medium">
              {stageWords(s.stage)}
              <span className="font-mono text-muted-foreground">{s.count}</span>
            </h2>
            {agents.length > 0 ? <p className="text-xs text-info">{agents.join(", ")} working</p> : null}
            {POSTING_STAGES.includes(s.stage) ? (
              s.count > 0 ? <Button variant="outline" size="sm" onClick={() => onPostings(s.stage)}>Show the postings</Button> : null
            ) : (
              <JobList jobs={s.jobs} agents={board.agents} onJob={onJob} />
            )}
          </section>
        )
      })}
    </div>
  )
}

function JobList({ jobs, agents, onJob }: { jobs: BoardJob[]; agents: Board["agents"]; onJob: (id: string) => void }) {
  if (jobs.length === 0) return <p className="text-sm text-muted-foreground">No job here.</p>
  return (
    <ul className="flex flex-col gap-2">
      {jobs.map((j) => {
        const agent = agents.find((a) => a.jobId === j.id)?.agent
        return (
          <li key={j.id}>
            <button type="button" onClick={() => onJob(j.id)} className="flex w-full flex-col rounded-md border bg-background p-2 text-left text-sm hover:border-ring focus-visible:outline-2 focus-visible:outline-ring">
              <span className="font-medium">{j.company}</span>
              <span className="text-muted-foreground">{j.role}</span>
              {j.why ? <span className="text-xs">{j.why}</span> : null}
              {agent ? <span className="text-xs text-info">{agent} working</span> : null}
            </button>
          </li>
        )
      })}
    </ul>
  )
}

function Postings({ scoredOnly }: { scoredOnly: boolean }) {
  const list = usePoll(core.postings, 5000)
  if (!list.data) return list.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the postings", text: list.error }} /> : <Skeleton className="h-40" />
  const postings = list.data.postings.filter((p) => !scoredOnly || p.score !== null).sort((a, b) => (b.score ?? -1) - (a.score ?? -1))
  return (
    <ul className="flex flex-col gap-3 text-sm">
      {postings.map((p) => (
        <li key={p.id} className="flex flex-col border-b pb-2">
          <span className="font-medium">{p.company}, {p.title}</span>
          <span className="text-muted-foreground">{stageWords(p.outcome)}{p.score !== null ? `, score ${p.score}` : ""}{p.reason ? `: ${p.reason}` : ""}</span>
          <PostingLink url={p.url} />
        </li>
      ))}
    </ul>
  )
}
