// The share of the batch and the budget of each kind of source, edited on the Sources page.

import { useState, type FormEvent } from "react"

import { core, type Share, type ShareKind } from "@/core/api"
import { NoticeAlert, errorText, type Notice } from "@/components/frame"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { usePoll } from "@/lib/use-poll"

// The browser draws its own arrows on a number box; the figure is typed.
const NO_SPINNER = "[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"

const NAMES: Record<ShareKind, string> = { portals: "Job portals", agency: "Agentur für Arbeit", company_boards: "Company boards" }

export function Shares() {
  const list = usePoll(core.sources, 5000)
  /** What the user has typed and not saved; null shows what is stored. */
  const [typed, setTyped] = useState<Record<string, string> | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice>(null)
  const shares = list.data?.shares ?? []
  if (shares.length === 0) return null

  const value = (s: Share, field: "share" | "budget") => typed?.[`${s.kind}.${field}`] ?? String(s[field] ?? "")
  const type = (key: string, text: string) => setTyped({ ...typed, [key]: text })
  const save = async (input: Parameters<typeof core.setShares>[0]) => {
    setBusy(true)
    try {
      await core.setShares(input)
      await list.refresh()
      setTyped(null)
      setNotice(null)
    } catch (error) {
      setNotice({ tone: "error", title: "The shares were not saved", text: errorText(error) })
    } finally {
      setBusy(false)
    }
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    void save({
      shares: Object.fromEntries(shares.map((s) => [s.kind, Number(value(s, "share"))])),
      budgets: Object.fromEntries(shares.map((s) => [s.kind, value(s, "budget") === "" ? null : Number(value(s, "budget"))])),
    })
  }

  return (
    <form onSubmit={submit} aria-label="Shares and budgets">
      <Card>
        <CardHeader>
          <CardTitle>Shares and budgets</CardTitle>
          <CardDescription>Each kind of source fills its share of the batch with its best jobs; slots it cannot fill go to the next best. A budget is the most fresh postings a run takes from it.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <NoticeAlert notice={notice} />
          <div className="grid grid-cols-[minmax(0,1fr)_6rem_7rem] items-center gap-2 text-sm">
            <span className="text-muted-foreground">Kind of source</span>
            <span className="text-muted-foreground">Share</span>
            <span className="text-muted-foreground">Budget</span>
            {shares.map((s) => (
              <div key={s.kind} className="contents">
                <span className="font-medium">{NAMES[s.kind]}</span>
                <Input type="number" className={NO_SPINNER} min={0} max={100} required aria-label={`Share of ${NAMES[s.kind]}`} value={value(s, "share")} onChange={(e) => type(`${s.kind}.share`, e.target.value)} />
                <Input type="number" className={NO_SPINNER} min={1} placeholder="No limit" aria-label={`Budget of ${NAMES[s.kind]}`} value={value(s, "budget")} onChange={(e) => type(`${s.kind}.budget`, e.target.value)} />
              </div>
            ))}
          </div>
        </CardContent>
        <CardFooter className="flex flex-wrap gap-2">
          <Button type="submit" size="sm" disabled={busy || typed === null}>Save</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void save({ preset: "germany" })}>Use Germany's shares</Button>
        </CardFooter>
      </Card>
    </form>
  )
}
