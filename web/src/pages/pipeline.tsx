// Pipeline: every application in the tracker on a board by status. Drag a card to another
// column to change its status (written to the tracker, as the CLI would); open a card for the
// job: its posting, the CV and letter sent, and its dates.

import { useEffect, useMemo, useState } from "react"
import { ExternalLinkIcon, FileTextIcon, GripVerticalIcon, SearchIcon } from "lucide-react"

import { documentUrl, morning, type DocumentItem, type HistoryView } from "@/api"
import { Frame, NoticeAlert, Well, errorText, type Notice } from "@/components/frame"
import { Kanban, KanbanBoard, KanbanColumn, KanbanColumnContent, KanbanItem, KanbanItemHandle, KanbanOverlay } from "@/components/reui/kanban"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { Label } from "@/components/ui/label"
import { usePoll } from "@/lib/use-poll"

type Row = Record<string, string>

/** The board's columns: the tracker statuses in the order a job moves through them. */
const COLUMNS: { status: string; label: string; also?: string[]; ink: string; closed?: boolean }[] = [
  { status: "Drafting", label: "Drafting", also: ["Evaluated"], ink: "var(--muted-foreground)" },
  { status: "Queued", label: "Queued for you", ink: "var(--muted-foreground)" },
  { status: "NeedsYou", label: "Needs you", ink: "var(--warning)" },
  { status: "Submitted", label: "Submitted", also: ["Applied"], ink: "var(--success)" },
  { status: "Interviewing", label: "Interviewing", ink: "var(--info)" },
  { status: "Offer", label: "Offer", ink: "var(--info)" },
  { status: "Rejected", label: "Rejected", ink: "var(--destructive)", closed: true },
  { status: "Withdrawn", label: "Withdrawn", also: ["Skipped"], ink: "var(--muted-foreground)", closed: true },
]

const columnOf = (status: string) => COLUMNS.find((c) => c.status === status || c.also?.includes(status))?.status ?? "Drafting"
const keyOf = (r: Row) => r["folder"] || `${r["company"]}|${r["role"]}`

export function PipelinePage() {
  const history = usePoll<HistoryView>(morning.history, 15000)
  const [query, setQuery] = useState("")
  const [showClosed, setShowClosed] = useState(false)
  const [open, setOpen] = useState<Row | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  const [board, setBoard] = useState<Record<string, Row[]>>({})

  const columns = COLUMNS.filter((c) => showClosed || !c.closed)
  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase()
    const out: Record<string, Row[]> = Object.fromEntries(COLUMNS.map((c) => [c.status, []]))
    for (const r of [...(history.data?.tracker ?? [])].reverse()) {
      if (r["archived"] === "true") continue
      if (q && !`${r["company"] ?? ""} ${r["role"] ?? ""}`.toLowerCase().includes(q)) continue
      out[columnOf(r["status"] ?? "")]?.push(r)
    }
    return out
  }, [history.data, query])
  useEffect(() => setBoard(grouped), [grouped])

  const canMove = (history.data?.statuses.length ?? 0) > 0
  const commit = async (value: Record<string, Row[]>, from: string, to: string, index: number) => {
    if (from === to) return
    const row = value[to]?.[index]
    if (!row?.["folder"]) return
    try {
      await morning.setTrackerStatus(row["folder"], to)
      setNotice({ tone: "info", title: "Status changed", text: `${row["company"] ?? row["folder"]}: ${row["status"]} → ${to}` })
    } catch (e) {
      setBoard(grouped)
      setNotice({ tone: "error", title: "The status did not change", text: errorText(e) })
    } finally {
      await history.refresh()
    }
  }

  if (!history.data) {
    return history.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the tracker", text: history.error }} /> : <Skeleton className="h-96 w-full" />
  }
  const total = history.data.tracker.length

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold">Pipeline</h1>
          <p className="max-w-prose text-sm text-muted-foreground">Every application in your tracker, by status. Drag a card to change its status; open it for the documents that were sent.</p>
        </div>
        <div className="flex flex-wrap items-center gap-4">
          <div className="relative">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input className="w-64 pl-8" placeholder="Company or role" aria-label="Filter by company or role" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <div className="flex items-center gap-2">
            <Switch id="closed" checked={showClosed} onCheckedChange={setShowClosed} />
            <Label htmlFor="closed">Rejected and withdrawn</Label>
          </div>
        </div>
      </header>
      <NoticeAlert notice={notice} />
      {history.data.trackerError ? <NoticeAlert notice={{ tone: "error", title: "The tracker could not be read", text: history.data.trackerError }} /> : null}
      {!canMove && total > 0 ? <p className="text-sm text-muted-foreground">Status changes are off: this server has no user data folder to write the tracker in.</p> : null}

      {total === 0 ? (
        <Empty className="flex-none border">
          <EmptyHeader>
            <EmptyTitle>No applications yet</EmptyTitle>
            <EmptyDescription>Each job a night tailors gets a row in your tracker, and a card here that moves as it goes from drafting to submitted to an interview.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <Kanban
          value={board}
          onValueChange={setBoard}
          getItemValue={keyOf}
          onValueCommit={(value, meta) => {
            if (meta.kind === "item") void commit(value, meta.activeContainer, meta.overContainer, meta.overIndex)
          }}
        >
          <KanbanBoard className="flex gap-3 overflow-x-auto pb-3">
            {columns.map((c) => (
              <KanbanColumn key={c.status} value={c.status} disabled className="w-56 shrink-0">
                <Frame
                  title={
                    <span className="flex items-center gap-2">
                      <span aria-hidden className="size-2.5 rounded-full" style={{ background: c.ink }} />
                      {c.label}
                    </span>
                  }
                  aside={<span className="font-mono text-xs">{board[c.status]?.length ?? 0}</span>}
                  className="h-full"
                >
                  <KanbanColumnContent value={c.status} className="min-h-24 rounded-lg border bg-well p-1.5">
                    {(board[c.status] ?? []).map((r) => (
                      <KanbanItem key={keyOf(r)} value={keyOf(r)} disabled={!canMove || !r["folder"]}>
                        <JobCard row={r} draggable={canMove && Boolean(r["folder"])} onOpen={() => setOpen(r)} />
                      </KanbanItem>
                    ))}
                  </KanbanColumnContent>
                </Frame>
              </KanbanColumn>
            ))}
          </KanbanBoard>
          <KanbanOverlay>
            {({ value }) => {
              const row = Object.values(board).flat().find((r) => keyOf(r) === value)
              return row ? <JobCard row={row} draggable onOpen={() => {}} /> : null
            }}
          </KanbanOverlay>
        </Kanban>
      )}
      <JobSheet row={open} onClose={() => setOpen(null)} />
    </div>
  )
}

function JobCard({ row, draggable, onOpen }: { row: Row; draggable: boolean; onOpen: () => void }) {
  return (
    <div className="group flex items-start gap-1 rounded-md border bg-card p-2.5 shadow-xs transition-colors hover:border-foreground/20">
      {draggable ? (
        <KanbanItemHandle className="-ml-1 cursor-grab rounded p-0.5 text-muted-foreground opacity-60 group-hover:opacity-100" aria-label={`Move ${row["company"] ?? "job"}`}>
          <GripVerticalIcon className="size-4" />
        </KanbanItemHandle>
      ) : null}
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 flex-col gap-1 text-left">
        <span className="truncate text-sm font-medium">{row["company"] || "Unknown company"}</span>
        <span className="line-clamp-2 text-xs text-muted-foreground">{row["role"]}</span>
        <span className="font-mono text-xs text-muted-foreground">{row["date_status_changed"] || row["date_added"]}</span>
      </button>
    </div>
  )
}

/** One job: the tracker's facts, and the CV and cover letter tailoring wrote, found in the recent runs. */
function JobSheet({ row, onClose }: { row: Row | null; onClose: () => void }) {
  const [docs, setDocs] = useState<{ runId: string; item: DocumentItem } | null | "loading">(null)
  const folder = row?.["folder"] ?? ""
  useEffect(() => {
    if (!folder) return setDocs(null)
    let stop = false
    setDocs("loading")
    void (async () => {
      try {
        const first = await morning.documents()
        for (const run of first.runs.slice(0, 8)) {
          const view = run.id === first.runId ? first : await morning.documents(run.id)
          const item = view.items.find((i) => i.folder === folder || i.folder?.endsWith(folder.replace(/^applications\//, "")))
          if (item && !stop) return setDocs({ runId: run.id, item })
        }
        if (!stop) setDocs(null)
      } catch {
        if (!stop) setDocs(null)
      }
    })()
    return () => {
      stop = true
    }
  }, [folder])

  return (
    <Sheet open={row !== null} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full gap-0 sm:max-w-lg">
        {row ? (
          <>
            <SheetHeader>
              <SheetTitle>{row["company"]}</SheetTitle>
              <SheetDescription>{row["role"]}</SheetDescription>
            </SheetHeader>
            <div className="flex flex-col gap-4 overflow-y-auto px-4 pb-6">
              <Well className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
                <span className="text-muted-foreground">Status</span>
                <span>
                  <Badge variant="outline">{row["status"]}</Badge>
                </span>
                {row["verdict"] ? (
                  <>
                    <span className="text-muted-foreground">Fit</span>
                    <span>{row["verdict"]}</span>
                  </>
                ) : null}
                <span className="text-muted-foreground">Added</span>
                <span className="font-mono">{row["date_added"]}</span>
                <span className="text-muted-foreground">Changed</span>
                <span className="font-mono">{row["date_status_changed"]}</span>
                {row["channel"] ? (
                  <>
                    <span className="text-muted-foreground">Channel</span>
                    <span>{row["channel"]}</span>
                  </>
                ) : null}
                {row["folder"] ? (
                  <>
                    <span className="text-muted-foreground">Folder</span>
                    <span className="truncate font-mono text-xs">{row["folder"]}</span>
                  </>
                ) : null}
              </Well>
              {row["source_url"] ? (
                <Button variant="outline" render={<a href={row["source_url"]} target="_blank" rel="noopener noreferrer" />}>
                  <ExternalLinkIcon data-icon="inline-start" />
                  Open the posting
                </Button>
              ) : null}
              {row["notes"] ? <p className="text-sm whitespace-pre-wrap text-muted-foreground">{row["notes"]}</p> : null}
              <section className="flex flex-col gap-2">
                <h3 className="text-sm font-medium">Documents sent</h3>
                {docs === "loading" ? <Skeleton className="h-16" /> : null}
                {docs && docs !== "loading" ? (
                  <ul className="flex flex-col gap-1.5">
                    {docs.item.files.map((f) => (
                      <li key={f.name}>
                        <a className="flex items-center gap-2 rounded-md border bg-well p-2.5 text-sm hover:bg-accent" href={documentUrl(docs.runId, docs.item.id, f.name)} target="_blank" rel="noopener noreferrer">
                          <FileTextIcon className="size-4 text-muted-foreground" />
                          <span className="flex-1">{f.label}</span>
                          <span className="font-mono text-xs text-muted-foreground">{Math.round(f.bytes / 1024)} KB</span>
                        </a>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {docs === null ? <p className="text-sm text-muted-foreground">No PDFs from the recent nights for this job; they are in its folder in your data directory.</p> : null}
              </section>
            </div>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  )
}
