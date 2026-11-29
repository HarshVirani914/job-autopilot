// Tracker history: every application and its status, changeable from here.

import { useState } from "react"
import { CircleCheckIcon, HistoryIcon } from "lucide-react"
import { morning, type HistoryView } from "@/api"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Separator } from "@/components/ui/separator"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useLoad, useAction, NoticeAlert, LoadState, Nothing, Section, when } from "@/morning/shared"

const REPLY_LABELS: Record<string, string> = {
  "interview-invite": "Interview invite",
  rejection: "Rejection",
  confirmation: "Confirmation",
  other: "Other",
}

/** A tracker row's status, changed through the tracker script when the user picks another. */
function StatusPicker({ row, statuses, busy, onSet }: { row: Record<string, string>; statuses: string[]; busy: boolean; onSet: (status: string) => void }) {
  const status = row["status"] ?? ""
  const folder = row["folder"] ?? ""
  if (statuses.length === 0 || folder === "") {
    return <Badge variant={status === "Interviewing" || status === "Offer" ? "default" : "outline"}>{status}</Badge>
  }
  return (
    <select
      aria-label={`Status of ${row["company"] ?? folder}`}
      className="h-8 rounded-md border bg-transparent px-2 text-sm disabled:opacity-50"
      value={status}
      disabled={busy}
      onChange={(e) => onSet(e.target.value)}
    >
      {statuses.includes(status) ? null : <option value={status}>{status}</option>}
      {statuses.map((s) => (
        <option key={s} value={s}>
          {s}
        </option>
      ))}
    </select>
  )
}

export function HistoryPage() {
  const { data, error, reload } = useLoad<HistoryView>(morning.history)
  const { busy, notice, run } = useAction(reload)
  const [filter, setFilter] = useState("")
  const [statusFilter, setStatusFilter] = useState("")
  const rows = [...(data?.tracker ?? [])].reverse().filter((r) => {
    if (statusFilter && r["status"] !== statusFilter) return false
    const q = filter.trim().toLowerCase()
    return q === "" || `${r["company"] ?? ""} ${r["role"] ?? ""}`.toLowerCase().includes(q)
  })
  const setRowStatus = (r: Record<string, string>, status: string) =>
    run(`status:${r["folder"]}`, async () => {
      await morning.setTrackerStatus(r["folder"] ?? "", status)
      return { tone: "info", title: "Tracker updated", text: `${r["company"] ?? r["folder"]}: ${r["status"]} → ${status}` }
    })
  const invites = data?.replies.filter((r) => r.class === "interview-invite") ?? []
  return (
    <div className="flex flex-col gap-6">
      <LoadState error={error} loading={data === null} />
      {invites.length > 0 ? (
        <Alert>
          <CircleCheckIcon />
          <AlertTitle>
            {invites.length === 1 ? "An interview invite" : `${invites.length} interview invites`}
          </AlertTitle>
          <AlertDescription>{invites.map((r) => `${r.company ?? r.from}${r.role ? `, ${r.role}` : ""} (${when(r.receivedAt)})`).join("; ")}</AlertDescription>
        </Alert>
      ) : null}
      {data ? (
        <>
          <Section title="Tracker" count={data.tracker.length}>
            {data.trackerError ? <p className="text-sm text-muted-foreground">{data.trackerError}</p> : null}
            {data.tracker.length === 0 && !data.trackerError ? (
              <Nothing icon={HistoryIcon} title="No applications yet" text="Rows of your tracker appear here." />
            ) : null}
            <NoticeAlert notice={notice} />
            {data.tracker.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                <Input className="max-w-64" placeholder="Search company or role" value={filter} onChange={(e) => setFilter(e.target.value)} />
                <select
                  aria-label="Show status"
                  className="h-9 rounded-md border bg-transparent px-2 text-sm"
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value)}
                >
                  <option value="">All statuses</option>
                  {[...new Set(data.tracker.map((r) => r["status"] ?? ""))].filter(Boolean).sort().map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}
            {data.tracker.length > 0 ? (
              <div className="rounded-lg border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Company</TableHead>
                      <TableHead>Role</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Channel</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.map((r, i) => (
                      <TableRow key={`${r["folder"] ?? ""}-${i}`}>
                        <TableCell>{r["company"]}</TableCell>
                        <TableCell className="max-w-64 truncate" title={r["notes"] || undefined}>{r["role"]}</TableCell>
                        <TableCell>
                          <StatusPicker row={r} statuses={data.statuses} busy={busy !== null} onSet={(status) => void setRowStatus(r, status)} />
                        </TableCell>
                        <TableCell className="text-muted-foreground">{r["channel"]}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : null}
          </Section>
          <Separator />
          <Section title="Employer replies" count={data.replies.length}>
            {data.replies.length === 0 ? <p className="text-sm text-muted-foreground">No replies read yet.</p> : null}
            <ul className="flex flex-col divide-y rounded-lg border empty:hidden">
              {data.replies.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                  <span className="min-w-0 truncate">
                    <span className="font-medium">{r.company ?? r.from}</span>
                    {r.role ? <span className="text-muted-foreground">, {r.role}</span> : null}
                  </span>
                  <span className="flex items-center gap-2">
                    {r.needsReview ? <Badge variant="outline">Check</Badge> : null}
                    <Badge variant={r.class === "interview-invite" ? "default" : "secondary"}>{REPLY_LABELS[r.class] ?? r.class}</Badge>
                    <span className="text-muted-foreground">{when(r.receivedAt)}</span>
                  </span>
                </li>
              ))}
            </ul>
          </Section>
          {data.provisional.length > 0 ? (
            <Section title="Provisional decisions" count={data.provisional.length}>
              <ul className="flex flex-col divide-y rounded-lg border">
                {data.provisional.map((d, i) => (
                  <li key={`${d.itemId}-${i}`} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                    <span className="font-mono">{d.itemId}</span>
                    <span className="text-muted-foreground">
                      {d.ok ? (d.decision === "approve" ? (d.edited ? "approved, edited" : "approved") : "rejected") : `${d.decision} failed`} · {when(d.at)}
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}
        </>
      ) : null}
    </div>
  )
}
