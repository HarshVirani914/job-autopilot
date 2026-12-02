// The searches saved per job portal, which an agent reads: add one, switch it, remove it.
// Owns that card on the Sources page.

import { useState, type FormEvent } from "react"
import { TrashIcon } from "lucide-react"

import { core, PORTALS, type Portal } from "@/core/api"
import { stageWords } from "@/core/words"
import { NoticeAlert, errorText, type Notice } from "@/components/frame"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { usePoll } from "@/lib/use-poll"

export function Searches() {
  const list = usePoll(core.searches, 5000)
  const [site, setSite] = useState<Portal>("linkedin")
  const [keywords, setKeywords] = useState("")
  const [location, setLocation] = useState("")
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice>(null)
  const searches = list.data?.searches ?? []

  const run = async (title: string, work: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await work()
      setNotice(null)
      await list.refresh()
      return true
    } catch (error) {
      setNotice({ tone: "error", title, text: errorText(error) })
      return false
    } finally {
      setBusy(false)
    }
  }
  const add = (event: FormEvent) => {
    event.preventDefault()
    void run("The search was not saved", () => core.addSearch(site, keywords, location)).then((saved) => saved && setKeywords(""))
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Job portal searches</CardTitle>
        <CardDescription>An agent reads these in the signed-in browser, under each portal's caps. A portal that is not signed in is left out of the run.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <NoticeAlert notice={notice ?? (list.error ? { tone: "error", title: "Could not list the searches", text: list.error } : null)} />
        {searches.length > 0 ? (
          <ul className="flex flex-col divide-y rounded-lg border">
            {searches.map((s) => (
              <li key={s.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                <span className="min-w-0 flex-1 break-words">
                  <span className="font-medium">{stageWords(s.site)}</span>: {s.keywords} <span className="text-muted-foreground">in {s.location}</span>
                </span>
                <Button size="icon-sm" variant="ghost" aria-label={`Remove ${s.id}`} disabled={busy} onClick={() => void run("The search was not removed", () => core.removeSearch(s.id))}>
                  <TrashIcon />
                </Button>
                <Switch aria-label={`Read ${s.id}`} checked={s.on} disabled={busy} onCheckedChange={(on) => void run("The search was not switched", () => core.setSearch(s.id, on))} />
              </li>
            ))}
          </ul>
        ) : list.data ? (
          <p className="text-sm text-muted-foreground">No saved search, so no portal is read.</p>
        ) : null}
        <form onSubmit={add} className="flex flex-wrap gap-2">
          <Select value={site} onValueChange={(v) => v && setSite(v as Portal)}>
            <SelectTrigger size="sm" aria-label="Portal">
              <SelectValue>{stageWords(site)}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {PORTALS.map((p) => (
                <SelectItem key={p} value={p}>{stageWords(p)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Input aria-label="Keywords" placeholder="Keywords" required value={keywords} onChange={(e) => setKeywords(e.target.value)} className="min-w-0 flex-1" />
          <Input aria-label="Place" placeholder="Deutschland" value={location} onChange={(e) => setLocation(e.target.value)} className="w-40" />
          <Button type="submit" size="sm" variant="outline" disabled={busy}>Save search</Button>
        </form>
      </CardContent>
    </Card>
  )
}
