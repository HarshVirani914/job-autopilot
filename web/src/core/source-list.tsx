// Every source a run may read, grouped by kind: whether it is on, what the last read gave and
// the switch. Owns that list on the Sources page.

import { Confirm } from "@/components/confirm"
import { useState } from "react"
import { TrashIcon } from "lucide-react"

import { AddBoard } from "@/core/add-board"
import { core, type SourceState } from "@/core/api"
import { stageWords } from "@/core/words"
import { NoticeAlert, errorText, type Notice } from "@/components/frame"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { usePoll } from "@/lib/use-poll"

const KINDS: [SourceState["kind"], string][] = [
  ["portal", "Job portals"],
  ["company_board", "Company boards"],
  ["agency_search", "Agentur für Arbeit searches"],
  ["collected", "Collected boards"],
]
/** Above this many, the list gets a field to narrow it. */
const NARROW_FROM = 12

const when = (at: string) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })

export function SourceList() {
  const list = usePoll(core.sources, 5000)
  const [find, setFind] = useState("")
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  const all = list.data?.sources ?? []
  const shown = all.filter((s) => `${s.system} ${s.board}`.toLowerCase().includes(find.trim().toLowerCase()))

  const set = async (key: string, on: boolean) => {
    setBusy(key)
    try {
      await core.setSource(key, on)
      setNotice(null)
      await list.refresh()
    } catch (error) {
      setNotice({ tone: "error", title: "The source was not switched", text: errorText(error) })
    } finally {
      setBusy(null)
    }
  }

  const remove = async (key: string) => {
    setBusy(key)
    try {
      await core.removeBoard(key)
      setNotice(null)
      await list.refresh()
    } catch (error) {
      setNotice({ tone: "error", title: "The board was not removed", text: errorText(error) })
    } finally {
      setBusy(null)
    }
  }

  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Every source">
      <NoticeAlert notice={notice ?? (list.error ? { tone: "error", title: "Could not list the sources", text: list.error } : null)} />
      <AddBoard onAdded={list.refresh} />
      {all.length > NARROW_FROM ? <Input type="search" aria-label="Find a source" placeholder="Find a source" value={find} onChange={(e) => setFind(e.target.value)} className="max-w-xs" /> : null}
      {KINDS.map(([kind, title]) => {
        const rows = shown.filter((s) => s.kind === kind)
        if (rows.length === 0) return null
        return (
          <div key={kind} className="flex min-w-0 flex-col gap-2">
            <h2 className="text-sm font-medium">{title}</h2>
            <div className="max-h-96 overflow-auto rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">Source</TableHead>
                    <TableHead>Last read</TableHead>
                    <TableHead className="text-right">Postings</TableHead>
                    <TableHead className="pr-4 text-right">Read it</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((s) => (
                    <TableRow key={s.key}>
                      <TableCell className="pl-4 whitespace-normal">
                        <span className="flex flex-wrap items-center gap-2 font-medium break-all">
                          {s.kind === "portal" ? stageWords(s.system) : `${stageWords(s.system)} ${s.board}`}
                          {s.state === "paused" ? <Badge variant="destructive">Paused</Badge> : s.state === "off" ? <Badge variant="outline">Off</Badge> : null}
                        </span>
                        {s.why || s.error ? <span className="block text-xs break-words text-muted-foreground">{s.why ?? `${s.error}${s.failures > 0 ? ` (${s.failures} in a row)` : ""}`}</span> : null}
                      </TableCell>
                      <TableCell className="text-muted-foreground">{s.lastReadAt ? when(s.lastReadAt) : "Never"}</TableCell>
                      <TableCell className="text-right font-mono">{s.postings ?? "—"}</TableCell>
                      <TableCell className="pr-4 text-right">
                        {s.removable ? (
                          <Confirm title={`Remove ${s.key} from your boards?`} about="Runs will no longer read it." confirm="Remove" onConfirm={() => void remove(s.key)}>
                            <Button size="icon-sm" variant="ghost" aria-label={`Remove ${stageWords(s.system)} ${s.board}`} disabled={busy === s.key} className="mr-2 align-middle">
                              <TrashIcon />
                            </Button>
                          </Confirm>
                        ) : null}
                        <Switch aria-label={`Read ${stageWords(s.system)}${s.kind === "portal" ? "" : ` ${s.board}`}`} checked={s.state === "on"} disabled={busy === s.key} onCheckedChange={(on) => void set(s.key, on)} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>
        )
      })}
    </section>
  )
}
