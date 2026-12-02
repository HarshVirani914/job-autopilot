// Pipeline: every application in the tracker as one dense table. The bar on top splits the jobs
// by status and doubles as the filter; sort by a column header; change a status from its row
// (written to the tracker, as the CLI would); open a row for the job's facts and the documents sent.

import { useEffect, useMemo, useState } from "react"
import { ArrowDownIcon, ArrowUpIcon, ExternalLinkIcon, FileTextIcon, SearchIcon } from "lucide-react"

import { documentUrl, morning, type DocumentItem, type HistoryView } from "@/api"
import { NoticeAlert, Well, errorText, type Notice } from "@/components/frame"
import { DistributionBar } from "@/components/ui/distribution-bar"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { cn } from "@/lib/utils"
import { usePoll } from "@/lib/use-poll"

type Row = Record<string, string>

/** The tracker statuses in the order a job moves through them; `also` statuses read as their group. */
const STAGES: { status: string; label: string; also?: string[]; ink: string }[] = [
  { status: "Drafting", label: "Drafting", also: ["Evaluated"], ink: "var(--muted-foreground)" },
  { status: "Queued", label: "Held for you", ink: "var(--chart-5)" },
  { status: "NeedsYou", label: "Needs you", ink: "var(--warning)" },
  { status: "Submitted", label: "Submitted", also: ["Applied"], ink: "var(--success)" },
  { status: "Replied", label: "Replied", ink: "color-mix(in oklch, var(--info) 60%, var(--success))" },
  { status: "Interviewing", label: "Interviewing", ink: "var(--info)" },
  { status: "Offer", label: "Offer", ink: "color-mix(in oklch, var(--info) 55%, white)" },
  { status: "Rejected", label: "Rejected", ink: "var(--destructive)" },
  { status: "Ghosted", label: "Ghosted", ink: "color-mix(in oklch, var(--destructive) 45%, var(--border))" },
  { status: "Withdrawn", label: "Withdrawn", also: ["Skipped"], ink: "var(--border)" },
]

const stageOf = (status: string) => STAGES.find((c) => c.status === status || c.also?.includes(status)) ?? STAGES[0]!
const keyOf = (r: Row) => r["folder"] || `${r["company"]}|${r["role"]}`

type SortKey = "company" | "status" | "changed"

export function PipelinePage() {
  const history = usePoll<HistoryView>(morning.history, 15000)
  const [query, setQuery] = useState("")
  const [stage, setStage] = useState<string | null>(null)
  const [sort, setSort] = useState<{ key: SortKey; down: boolean }>({ key: "changed", down: true })
  const [open, setOpen] = useState<Row | null>(null)
  const [notice, setNotice] = useState<Notice>(null)

  const rows = useMemo(() => (history.data?.tracker ?? []).filter((r) => r["archived"] !== "true"), [history.data])
  const counts = useMemo(() => {
    const out: Record<string, number> = Object.fromEntries(STAGES.map((c) => [c.status, 0]))
    for (const r of rows) out[stageOf(r["status"] ?? "").status]! += 1
    return out
  }, [rows])
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    const order = (r: Row) => STAGES.indexOf(stageOf(r["status"] ?? ""))
    const value = (r: Row) => (sort.key === "company" ? (r["company"] ?? "").toLowerCase() : sort.key === "status" ? order(r) : (r["date_status_changed"] || r["date_added"] || ""))
    return rows
      .filter((r) => (stage === null || stageOf(r["status"] ?? "").status === stage) && (!q || `${r["company"] ?? ""} ${r["role"] ?? ""}`.toLowerCase().includes(q)))
      .sort((a, b) => (value(a) < value(b) ? -1 : value(a) > value(b) ? 1 : 0) * (sort.down ? -1 : 1))
  }, [rows, query, stage, sort])

  const canMove = (history.data?.statuses.length ?? 0) > 0
  const move = async (row: Row, to: string) => {
    if (!row["folder"] || to === row["status"]) return
    try {
      await morning.setTrackerStatus(row["folder"], to)
      setNotice({ tone: "info", title: "Status changed", text: `${row["company"] ?? row["folder"]}: ${row["status"]} to ${to}` })
    } catch (e) {
      setNotice({ tone: "error", title: "The status did not change", text: errorText(e) })
    } finally {
      await history.refresh()
    }
  }

  if (!history.data) {
    return history.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the tracker", text: history.error }} /> : <Skeleton className="h-96 w-full" />
  }
  const sortBy = (key: SortKey) => setSort((s) => ({ key, down: s.key === key ? !s.down : key === "changed" }))
  const head = (key: SortKey, label: string, className?: string) => (
    <TableHead className={className} aria-sort={sort.key === key ? (sort.down ? "descending" : "ascending") : "none"}>
      <button type="button" onClick={() => sortBy(key)} className="inline-flex items-center gap-1 rounded-sm hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
        {label}
        {sort.key === key ? sort.down ? <ArrowDownIcon className="size-3.5" /> : <ArrowUpIcon className="size-3.5" /> : null}
      </button>
    </TableHead>
  )

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">Pipeline</h1>
        <p className="max-w-prose text-sm text-muted-foreground">
          <span className="font-mono">{rows.length}</span> applications in your tracker. Pick a status to filter; open a row for the documents that were sent.
        </p>
      </header>
      <NoticeAlert notice={notice} />
      {history.data.trackerError ? <NoticeAlert notice={{ tone: "error", title: "The tracker could not be read", text: history.data.trackerError }} /> : null}
      {!canMove && rows.length > 0 ? <p className="text-sm text-muted-foreground">Status changes are off: this server has no user data folder to write the tracker in.</p> : null}

      {rows.length === 0 ? (
        <Empty className="flex-none border">
          <EmptyHeader>
            <EmptyTitle>No applications yet</EmptyTitle>
            <EmptyDescription>Each job a run tailors gets a row in your tracker, and a row here that moves as it goes from drafting to submitted to an interview.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          <DistributionBar showLegend={false} segments={STAGES.map((c) => ({ name: c.label, value: counts[c.status] ?? 0, color: c.ink }))} />
          <div className="flex flex-wrap items-center gap-x-1 gap-y-2" role="group" aria-label="Filter by status">
            <FilterChip active={stage === null} onClick={() => setStage(null)} label="All" count={rows.length} />
            {STAGES.filter((c) => (counts[c.status] ?? 0) > 0).map((c) => (
              <FilterChip key={c.status} active={stage === c.status} onClick={() => setStage(stage === c.status ? null : c.status)} label={c.label} count={counts[c.status] ?? 0} ink={c.ink} />
            ))}
            <div className="relative ml-auto">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input className="w-64 pl-8" placeholder="Company or role" aria-label="Filter by company or role" value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
          </div>
          <div className="overflow-x-auto rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  {head("company", "Company", "pl-4")}
                  <TableHead>Role</TableHead>
                  {head("status", "Status")}
                  <TableHead>Fit</TableHead>
                  {head("changed", "Changed", "pr-4 text-right")}
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.map((r) => (
                  <TableRow key={keyOf(r)} className="cursor-pointer" onClick={() => setOpen(r)}>
                    <TableCell className="pl-4 font-medium">
                      <button type="button" className="text-left focus-visible:outline-2 focus-visible:outline-ring" onClick={() => setOpen(r)}>
                        {r["company"] || "Unknown company"}
                      </button>
                    </TableCell>
                    <TableCell className="max-w-72 truncate text-muted-foreground">{r["role"]}</TableCell>
                    <TableCell onClick={(e) => e.stopPropagation()}>
                      <StatusCell row={r} statuses={history.data!.statuses} canMove={canMove && Boolean(r["folder"])} onMove={(to) => void move(r, to)} />
                    </TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">{r["verdict"]}</TableCell>
                    <TableCell className="pr-4 text-right font-mono text-xs text-muted-foreground">{r["date_status_changed"] || r["date_added"]}</TableCell>
                  </TableRow>
                ))}
                {shown.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={5} className="py-8 text-center text-muted-foreground">
                      No application matches.
                    </TableCell>
                  </TableRow>
                ) : null}
              </TableBody>
            </Table>
          </div>
        </>
      )}
      <JobSheet row={open} onClose={() => setOpen(null)} />
    </div>
  )
}

function FilterChip({ active, onClick, label, count, ink }: { active: boolean; onClick: () => void; label: string; count: number; ink?: string }) {
  return (
    <Button type="button" size="sm" variant={active ? "secondary" : "ghost"} aria-pressed={active} onClick={onClick} className={cn(!active && "text-muted-foreground")}>
      {ink ? <span aria-hidden className="size-2 rounded-full" style={{ background: ink }} /> : null}
      {label}
      <span className="font-mono text-xs text-muted-foreground">{count}</span>
    </Button>
  )
}

/** A row's status: its ink and name, and where the tracker can be written, a menu of the statuses to change it. */
function StatusCell({ row, statuses, canMove, onMove }: { row: Row; statuses: string[]; canMove: boolean; onMove: (to: string) => void }) {
  const status = row["status"] ?? ""
  const label = (
    <span className="inline-flex items-center gap-2">
      <span aria-hidden className="size-2 rounded-full" style={{ background: stageOf(status).ink }} />
      {status === "NeedsYou" ? "Needs you" : status}
    </span>
  )
  if (!canMove) return label
  return (
    <Select value={status} onValueChange={(v) => v && onMove(v)}>
      <SelectTrigger size="sm" aria-label={`Status of ${row["company"] ?? "job"}`} className="h-7 w-40 border-transparent bg-transparent px-1.5 hover:bg-accent">
        <SelectValue>{label}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {statuses.map((x) => (
          <SelectItem key={x} value={x}>
            {x === "NeedsYou" ? "Needs you" : x}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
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
                {docs === null ? <p className="text-sm text-muted-foreground">No PDFs from the recent runs for this job; they are in its folder in your data directory.</p> : null}
              </section>
            </div>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  )
}
