// Settings: one page for everything a user may change, in sections down a list on the left. Each
// section saves to the file that holds its values (search.yml, pipeline.yml, autopilot.env) through
// the same validated route, so a refused change leaves the file as it was. Secrets are written
// to the Keychain and never shown again.

import { useEffect, useState, type ComponentType, type SVGProps } from "react"
import { FeatherIcon, SaveIcon } from "lucide-react"

import { control, type AgentKind, type SettingsChange, type SettingsView } from "@/api"
import { AntigravityMark, ClaudeCodeMark, CodexMark } from "@/components/agent-icons"
import { NoticeAlert, PageHeader, errorText, type Notice } from "@/components/frame"
import { SettingRow, SettingsGroup } from "@/components/setting"
import { MailPage } from "@/pages/mail-settings"
import { OwnAgent } from "@/pages/own-agent"
import { ModelPage } from "@/pages/model-settings"
import { TagInput } from "@/components/tag-input"
import { VaultPage } from "@/morning/vault"
import { SETTINGS_SECTIONS } from "@/routes"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { Spinner } from "@/components/ui/spinner"
import { Separator } from "@/components/ui/separator"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { cn } from "cn"
import { usePoll } from "@/lib/use-poll"

const AGENT_MARKS: Record<AgentKind, ComponentType<SVGProps<SVGSVGElement>>> = { hermes: FeatherIcon, claude: ClaudeCodeMark, antigravity: AntigravityMark, codex: CodexMark }

const SITES = ["linkedin", "xing", "stepstone", "indeed"] as const
const SITE_LABELS: Record<string, string> = { linkedin: "LinkedIn", xing: "XING", stepstone: "StepStone", indeed: "Indeed" }
const GERMAN_LEVELS = ["A1", "A2", "B1", "B2", "C1", "C2", "native"]

export function SettingsPage({ tab }: { tab?: string }) {
  const kind = SETTINGS_SECTIONS.some((x) => x.id === tab) ? tab! : "search"
  const section = SETTINGS_SECTIONS.find((x) => x.id === kind)!
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Settings">Everything you can change, kept in your files and checked before it is saved. Changes to a run apply from the next run.</PageHeader>
      <div className="grid gap-x-12 gap-y-6 lg:grid-cols-[13rem_minmax(0,1fr)]">
        <nav aria-label="Settings sections" className="flex gap-1 overflow-x-auto pb-1 lg:sticky lg:top-6 lg:flex-col lg:self-start lg:overflow-visible lg:pb-0">
          {SETTINGS_SECTIONS.map((x) => (
            <a
              key={x.id}
              href={`#settings/${x.id}`}
              aria-current={x.id === kind ? "page" : undefined}
              className={cn(
                "shrink-0 rounded-md px-2.5 py-1.5 text-sm whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
                x.id === kind && "bg-accent text-foreground",
              )}
            >
              {x.label}
            </a>
          ))}
        </nav>
        <div className="flex min-w-0 max-w-3xl flex-col gap-5">
          <div>
            <h2 className="text-lg font-semibold">{section.label}</h2>
            <p className="text-sm text-muted-foreground">{section.about}</p>
          </div>
          {kind === "search" ? <SearchForm /> : null}
          {kind === "boards" ? <BoardsForm /> : null}
          {kind === "work" ? <NightForm /> : null}
          {kind === "notifications" ? <NotificationsForm /> : null}
          {kind === "agent" ? <AgentPage /> : null}
          {kind === "model" ? <ModelPage /> : null}
          {kind === "mailbox" ? <MailPage /> : null}
          {kind === "vault" ? <VaultPage /> : null}
        </div>
      </div>
    </div>
  )
}

function useSettingsSave() {
  const settings = usePoll(control.settings, 0)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<Notice>(null)
  const save = async (change: SettingsChange, text = "The next run uses these settings.") => {
    setSaving(true)
    try {
      await control.saveSettings(change)
      setNotice({ tone: "info", title: "Saved", text })
      await settings.refresh()
    } catch (e) {
      setNotice({ tone: "error", title: "Nothing was saved", text: errorText(e) })
    } finally {
      setSaving(false)
    }
  }
  return { settings, saving, notice, save }
}

/** Why a typed whole number cannot be saved, or null when it can; an empty one is allowed when `optional`. */
function whole(text: string, name: string, min: number, max: number, optional = false): string | null {
  if (text.trim() === "") return optional ? null : `${name} needs a number`
  const n = Number(text)
  return Number.isInteger(n) && n >= min && n <= max ? null : `${name}: a whole number from ${min} to ${max}`
}

function Problems({ list }: { list: (string | null)[] }) {
  const shown = list.filter((p): p is string => p !== null)
  return shown.length > 0 ? <p role="alert" className="text-xs text-destructive">{shown.join(". ")}</p> : null
}

function SaveBar({ saving, blocked, onUndo }: { saving: boolean; blocked?: boolean; onUndo: () => void }) {
  return (
    <div className="flex gap-2 pt-1">
      <Button type="submit" disabled={saving || blocked}>
        {saving ? <Spinner data-icon="inline-start" /> : <SaveIcon data-icon="inline-start" />}
        Save
      </Button>
      <Button type="button" variant="ghost" disabled={saving} onClick={onUndo}>
        Undo changes
      </Button>
    </div>
  )
}

/** The loading and error states every form starts with; null once the settings and the file they came from are readable. */
function gate(settings: { data: SettingsView | null; error: string | null }, file: "search" | "pipeline") {
  const s = settings.data
  if (!s) return settings.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the settings", text: settings.error }} /> : <Skeleton className="h-96" />
  const broken = s[file].error
  return broken ? <NoticeAlert notice={{ tone: "error", title: `${file}.yml cannot be read`, text: broken }} /> : null
}

function SearchForm() {
  const { settings, saving, notice, save } = useSettingsSave()
  const s = settings.data
  const [en, setEn] = useState<string[]>([])
  const [de, setDe] = useState<string[]>([])
  const [skip, setSkip] = useState<string[]>([])
  const [inside, setInside] = useState<string[]>([])
  const [remote, setRemote] = useState<string[]>([])
  const [fresh, setFresh] = useState("30")
  const [level, setLevel] = useState("B2")
  const load = (v: SettingsView) => {
    setEn(v.search.titles.en)
    setDe(v.search.titles.de)
    setSkip(v.search.exclusions)
    setInside(v.search.locations.inside)
    setRemote(v.search.locations.remoteOpenTo)
    setFresh(String(v.search.freshnessDays ?? 30))
    setLevel(v.search.germanMaxLevel ?? "B2")
  }
  useEffect(() => {
    if (s) load(s)
  }, [s])
  const blocked = gate(settings, "search")
  if (blocked || !s) return blocked
  const problems = [inside.length === 0 ? "Name at least one place" : null, whole(fresh, "Freshness", 1, 365)]
  return (
    <form
      className="flex flex-col gap-6"
      onSubmit={(e) => {
        e.preventDefault()
        void save({ search: { titles: { en, de }, exclusions: skip, locations: { inside, remoteOpenTo: remote }, freshnessDays: Number(fresh), germanMaxLevel: level } })
      }}
    >
      <NoticeAlert notice={notice} />
      <SettingsGroup title="Titles" aside={<code title={s.search.path}>{fileName(s.search.path)}</code>}>
        <SettingRow label="English" htmlFor="titles-en" hint="A posting must name one of these to be considered. Paste a list to add many.">
          <TagInput id="titles-en" value={en} onChange={setEn} placeholder="Add a title or topic and press Enter" />
        </SettingRow>
        <SettingRow label="German" htmlFor="titles-de">
          <TagInput id="titles-de" value={de} onChange={setDe} placeholder="The same in German" />
        </SettingRow>
        <SettingRow label="Leave out" htmlFor="exclusions" hint="A posting with one of these in its title is skipped.">
          <TagInput id="exclusions" value={skip} onChange={setSkip} placeholder="Senior, Java, Manager" />
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title="Where and how fresh">
        <SettingRow label="Places" htmlFor="inside" hint="A job in one of these is inside your search area.">
          <TagInput id="inside" value={inside} onChange={setInside} placeholder="Berlin, Germany" />
        </SettingRow>
        <SettingRow label="Remote roles open to" htmlFor="remote" hint="A remote job is kept when it is open to one of these.">
          <TagInput id="remote" value={remote} onChange={setRemote} placeholder="EU, Europe, DACH" />
        </SettingRow>
        <SettingRow label="Posted within (days)" htmlFor="fresh" hint="Older postings are dropped; younger ones score higher.">
          <Input id="fresh" className="w-28" inputMode="numeric" value={fresh} onChange={(e) => setFresh(e.target.value)} />
        </SettingRow>
        <SettingRow label="German level" hint="The highest level a posting may ask for. A posting that asks for more is dropped.">
          <ToggleGroup value={[level]} onValueChange={(v: string[]) => v[0] && setLevel(v[0])} variant="outline" aria-label="Highest German level" className="flex-wrap">
            {GERMAN_LEVELS.map((l) => (
              <ToggleGroupItem key={l} value={l}>
                {l}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </SettingRow>
      </SettingsGroup>
      <Problems list={problems} />
      <SaveBar saving={saving} blocked={problems.some(Boolean)} onUndo={() => load(s)} />
    </form>
  )
}

interface BoardsDraft {
  sites: string[]
  keywords: string[]
  location: string
  within: string
  caps: Record<string, { views: string; searches: string; applications: string }>
}

const capText = (n: number | null | undefined) => (n === null || n === undefined ? "" : String(n))

function boardsDraft(s: SettingsView): BoardsDraft {
  return {
    sites: s.search.boards.sites,
    keywords: s.search.boards.keywords,
    location: s.search.boards.location,
    within: String(s.search.boards.postedWithinDays),
    caps: Object.fromEntries(SITES.map((site) => [site, { views: capText(s.pipeline.caps[site]?.views), searches: capText(s.pipeline.caps[site]?.searches), applications: capText(s.pipeline.caps[site]?.applications) }])),
  }
}

function BoardsForm() {
  const { settings, saving, notice, save } = useSettingsSave()
  const s = settings.data
  const [d, setD] = useState<BoardsDraft | null>(null)
  useEffect(() => {
    if (s) setD(boardsDraft(s))
  }, [s])
  const blocked = gate(settings, "search") ?? gate(settings, "pipeline")
  if (blocked || !s || !d) return blocked
  const set = (patch: Partial<BoardsDraft>) => setD({ ...d, ...patch })
  const setCap = (site: string, key: "views" | "searches" | "applications", value: string) => set({ caps: { ...d.caps, [site]: { ...d.caps[site]!, [key]: value } } })
  const problems = [
    d.sites.length > 0 && d.keywords.length === 0 ? "A board needs at least one search" : null,
    !d.location.trim() ? "Name a place to search" : null,
    whole(d.within, "Posted within", 1, 30),
    ...SITES.flatMap((site) => (["views", "searches", "applications"] as const).map((k) => whole(d.caps[site]![k], `${SITE_LABELS[site]} ${k}`, 0, 1000, true))),
  ]
  const cap = (v: string) => (v.trim() === "" ? null : Number(v))
  return (
    <form
      className="flex flex-col gap-6"
      onSubmit={(e) => {
        e.preventDefault()
        void save({
          search: { boards: { sites: d.sites, ...(d.keywords.length > 0 ? { keywords: d.keywords } : {}), location: d.location, postedWithinDays: Number(d.within) } },
          pipeline: { caps: Object.fromEntries(SITES.map((site) => [site, { views: cap(d.caps[site]!.views), searches: cap(d.caps[site]!.searches), applications: cap(d.caps[site]!.applications) }])) },
        })
      }}
    >
      <NoticeAlert notice={notice} />
      <SettingsGroup title="Boards and their caps" aside="over any 24 hours; empty means no cap">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-muted-foreground">
                <th className="py-2 pr-3 font-normal">Board</th>
                <th className="px-3 py-2 font-normal">Read it</th>
                <th className="px-3 py-2 font-normal">Job pages</th>
                <th className="px-3 py-2 font-normal">Search pages</th>
                <th className="px-3 py-2 font-normal">Applications</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {SITES.map((site) => (
                <tr key={site}>
                  <td className="py-2.5 pr-3 font-medium">{SITE_LABELS[site]}</td>
                  <td className="px-3 py-2.5">
                    <Switch
                      aria-label={`Read ${SITE_LABELS[site]}`}
                      checked={d.sites.includes(site)}
                      onCheckedChange={(on) => set({ sites: SITES.filter((x) => (x === site ? on : d.sites.includes(x))) })}
                    />
                  </td>
                  {(["views", "searches", "applications"] as const).map((k) => (
                    <td key={k} className="px-3 py-2.5">
                      <Input aria-label={`${SITE_LABELS[site]} ${k}`} className="h-8 w-20 font-mono" inputMode="numeric" placeholder="no cap" value={d.caps[site]![k]} onChange={(e) => setCap(site, k, e.target.value)} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="py-3 text-xs/5 text-muted-foreground">Only a board's own pages and forms count. An application on a company's own page counts against nothing.</p>
      </SettingsGroup>
      <SettingsGroup title="What the boards search for" aside={<code title={s.search.path}>{fileName(s.search.path)}</code>}>
        <SettingRow label="Searches" htmlFor="board-keywords" hint="Each one is typed into every board you read.">
          <TagInput id="board-keywords" value={d.keywords} onChange={(keywords) => set({ keywords })} placeholder="Working Student AI" />
        </SettingRow>
        <SettingRow label="Place" htmlFor="board-location">
          <Input id="board-location" className="w-64" value={d.location} onChange={(e) => set({ location: e.target.value })} />
        </SettingRow>
        <SettingRow label="Posted within (days)" htmlFor="board-within">
          <Input id="board-within" className="w-28" inputMode="numeric" value={d.within} onChange={(e) => set({ within: e.target.value })} />
        </SettingRow>
      </SettingsGroup>
      <Problems list={problems} />
      <SaveBar saving={saving} blocked={problems.some(Boolean)} onUndo={() => setD(boardsDraft(s))} />
    </form>
  )
}

interface NightDraft {
  batch: string
  rounds: string
  early: boolean
  earlyScore: string
  route: boolean
  budget: string
  minGap: string
  maxGap: string
  timezone: string
}

function nightDraft(s: SettingsView): NightDraft {
  return {
    batch: String(s.search.batchSize ?? 15),
    rounds: String(s.pipeline.maxRounds),
    early: s.search.earlySelectScore !== null,
    earlyScore: String(s.search.earlySelectScore ?? 0.9),
    route: s.search.routeBoardJobs,
    budget: String(s.search.discoveryBudgetMinutes ?? 75),
    minGap: String(s.pipeline.pacing.minGapSeconds),
    maxGap: String(s.pipeline.pacing.maxGapSeconds),
    timezone: s.pipeline.timezone,
  }
}

function NightForm() {
  const { settings, saving, notice, save } = useSettingsSave()
  const s = settings.data
  const [d, setD] = useState<NightDraft | null>(null)
  useEffect(() => {
    if (s) setD(nightDraft(s))
  }, [s])
  const blocked = gate(settings, "search") ?? gate(settings, "pipeline")
  if (blocked || !s || !d) return blocked
  const set = (patch: Partial<NightDraft>) => setD({ ...d, ...patch })
  const score = Number(d.earlyScore)
  const problems = [
    whole(d.batch, "Jobs a run", 1, 100),
    whole(d.rounds, "Search rounds", 1, 20),
    whole(d.budget, "Reading time", 1, 600),
    whole(d.minGap, "Shortest pause", 0, 3600),
    whole(d.maxGap, "Longest pause", 0, 3600),
    Number(d.maxGap) < Number(d.minGap) ? "The longest pause is shorter than the shortest" : null,
    d.early && !(score >= 0 && score <= 1) ? "Early selection score: a number from 0 to 1" : null,
    !d.timezone.trim() ? "Name a time zone such as Europe/Berlin" : null,
  ]
  return (
    <form
      className="flex flex-col gap-6"
      onSubmit={(e) => {
        e.preventDefault()
        void save({
          search: { batchSize: Number(d.batch), earlySelectScore: d.early ? score : null, routeBoardJobs: d.route, discoveryBudgetMinutes: Number(d.budget) },
          pipeline: { maxRounds: Number(d.rounds), pacing: { minGapSeconds: Number(d.minGap), maxGapSeconds: Number(d.maxGap) }, timezone: d.timezone },
        })
      }}
    >
      <NoticeAlert notice={notice} />
      <SettingsGroup title="Choosing jobs" aside={<code title={s.search.path}>{fileName(s.search.path)}</code>}>
        <SettingRow label="Jobs a run" htmlFor="batch" hint="How many jobs one run tailors and applies to.">
          <Input id="batch" className="w-28 font-mono" inputMode="numeric" value={d.batch} onChange={(e) => set({ batch: e.target.value })} />
        </SettingRow>
        <SettingRow label="Search rounds" htmlFor="rounds" hint="More rounds look further for new postings but take longer.">
          <Input id="rounds" className="w-28 font-mono" inputMode="numeric" value={d.rounds} onChange={(e) => set({ rounds: e.target.value })} />
        </SettingRow>
        <SettingRow label="Reading time (minutes)" htmlFor="budget" hint="How long one read of the boards may take. What is left carries over to the next run.">
          <Input id="budget" className="w-28 font-mono" inputMode="numeric" value={d.budget} onChange={(e) => set({ budget: e.target.value })} />
        </SettingRow>
        <SettingRow label="Follow board jobs to the employer" hint="Before a job from a board is chosen, the agent opens its apply button, so only jobs that can be applied to are tailored.">
          <Switch aria-label="Follow board jobs to the employer" checked={d.route} onCheckedChange={(route) => set({ route })} />
        </SettingRow>
        <SettingRow label="Choose early" hint="Pick a job as soon as it scores high enough, while the boards are still being read, so tailoring starts at once.">
          <div className="flex items-center gap-3">
            <Switch aria-label="Choose early" checked={d.early} onCheckedChange={(early) => set({ early })} />
            <Input aria-label="Score needed" className="w-24 font-mono" inputMode="decimal" disabled={!d.early} value={d.earlyScore} onChange={(e) => set({ earlyScore: e.target.value })} />
            <span className="text-xs text-muted-foreground">score from 0 to 1</span>
          </div>
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title="Pace and clock" aside={<code title={s.pipeline.path}>{fileName(s.pipeline.path)}</code>}>
        <SettingRow label="Pause between actions (seconds)" hint="After each action on a board the agent waits a random time between these, as a person would.">
          <div className="flex items-center gap-2">
            <Input aria-label="Shortest pause" className="w-24 font-mono" inputMode="numeric" value={d.minGap} onChange={(e) => set({ minGap: e.target.value })} />
            <span className="text-muted-foreground">to</span>
            <Input aria-label="Longest pause" className="w-24 font-mono" inputMode="numeric" value={d.maxGap} onChange={(e) => set({ maxGap: e.target.value })} />
          </div>
        </SettingRow>
        <SettingRow label="Time zone" htmlFor="tz" hint="Clock times here, such as quiet hours, are read in it. A run can start at any hour.">
          <Input id="tz" className="w-56" placeholder="Europe/Berlin" value={d.timezone} onChange={(e) => set({ timezone: e.target.value })} />
        </SettingRow>
      </SettingsGroup>
      <Problems list={problems} />
      <SaveBar saving={saving} blocked={problems.some(Boolean)} onUndo={() => setD(nightDraft(s))} />
    </form>
  )
}

function NotificationsForm() {
  const { settings, saving, notice, save } = useSettingsSave()
  const s = settings.data
  const [silent, setSilent] = useState(false)
  const [hoursOn, setHoursOn] = useState(false)
  const [start, setStart] = useState("23:00")
  const [end, setEnd] = useState("08:00")
  const load = (v: SettingsView) => {
    setSilent(v.pipeline.notifications.silent)
    setHoursOn(v.pipeline.notifications.quietHours.enabled)
    setStart(v.pipeline.notifications.quietHours.start)
    setEnd(v.pipeline.notifications.quietHours.end)
  }
  useEffect(() => {
    if (s) load(s)
  }, [s])
  const blocked = gate(settings, "pipeline")
  if (blocked || !s) return blocked
  const problems = [hoursOn && start === end ? "Quiet hours cannot start and end at the same time" : null]
  return (
    <form
      className="flex flex-col gap-6"
      onSubmit={(e) => {
        e.preventDefault()
        void save({ pipeline: { notifications: { silent, quietHours: { enabled: hoursOn, start, end } } } }, "Saved. It takes effect at once; no restart.")
      }}
    >
      <NoticeAlert notice={notice} />
      {s.pipeline.notifications.silentNow ? (
        <NoticeAlert notice={{ tone: "info", title: "Silent right now", text: "Nothing notifies you at the moment. Jobs that need you wait in Needs you." }} />
      ) : null}
      <SettingsGroup title="Silent mode" aside={<code title={s.pipeline.path}>{fileName(s.pipeline.path)}</code>}>
        <SettingRow
          label="Stay silent until I turn it off"
          hint="No macOS notification and no chat message: not for a job that needs you, not for jobs waiting for your approval, not when a run ends. Runs go on. When silence ends you get one message listing what you missed. In a terminal: otium quiet on or off."
        >
          <Switch aria-label="Stay silent until I turn it off" checked={silent} onCheckedChange={setSilent} />
        </SettingRow>
        <SettingRow label="Quiet hours" hint={`Silent every day between two times, read in ${s.pipeline.timezone}. They may pass midnight.`}>
          <div className="flex flex-wrap items-center gap-3">
            <Switch aria-label="Quiet hours" checked={hoursOn} onCheckedChange={setHoursOn} />
            <Input aria-label="From" type="time" className="w-32" disabled={!hoursOn} value={start} onChange={(e) => setStart(e.target.value)} />
            <span className="text-muted-foreground">to</span>
            <Input aria-label="Until" type="time" className="w-32" disabled={!hoursOn} value={end} onChange={(e) => setEnd(e.target.value)} />
          </div>
        </SettingRow>
      </SettingsGroup>
      <Problems list={problems} />
      <SaveBar saving={saving} blocked={problems.some(Boolean)} onUndo={() => load(s)} />
    </form>
  )
}

function AgentPage() {
  const settings = usePoll(control.settings, 0)
  const s = settings.data
  if (!s) return settings.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the settings", text: settings.error }} /> : <Skeleton className="h-48" />
  return (
    <div className="max-w-3xl">
      <AgentFrame agent={s.agent} onSaved={settings.refresh} />
    </div>
  )
}

/**
 * Which agent harness a start from the dashboard runs in, and how to start a run from an
 * agent's own app instead. Either way the pipeline owns the run, so every page here shows it.
 */
function AgentFrame({ agent, onSaved }: { agent: SettingsView["agent"]; onSaved: () => Promise<void> }) {
  const [notice, setNotice] = useState<Notice>(null)
  const [saving, setSaving] = useState(false)
  const pick = async (kind: AgentKind) => {
    if (kind === agent.kind) return
    setSaving(true)
    try {
      await control.saveSettings({ agent: kind })
      setNotice({ tone: "info", title: "Agent changed", text: `Start, Resume and Apply now run in ${agent.choices.find((c) => c.kind === kind)?.label ?? kind} from now on.` })
    } catch (e) {
      setNotice({ tone: "error", title: "The agent did not change", text: errorText(e) })
    } finally {
      setSaving(false)
      await onSaved()
    }
  }
  const [model, setModel] = useState(agent.model)
  useEffect(() => setModel(agent.model), [agent.model])
  const saveModel = async (change: { agentModel?: string; agentEffort?: string }) => {
    setSaving(true)
    try {
      await control.saveSettings(change)
      setNotice({ tone: "info", title: "Saved", text: "The next start from the dashboard passes this to the agent." })
    } catch (e) {
      setNotice({ tone: "error", title: "Not saved", text: errorText(e) })
    } finally {
      setSaving(false)
      await onSaved()
    }
  }
  const current = agent.choices.find((c) => c.kind === agent.kind)
  return (
    <div className="flex flex-col gap-4 text-sm">
        <NoticeAlert notice={notice} />
        <FieldGroup className="gap-3">
          <Field>
            <FieldLabel id="agent-label">Which agent does the work</FieldLabel>
            <FieldDescription>Start, Resume and Apply on this dashboard run in the one you pick. It takes effect at the next start, no restart needed.</FieldDescription>
            <div role="radiogroup" aria-labelledby="agent-label" className="grid gap-2 sm:grid-cols-2">
              {agent.choices.map((c) => {
                const on = c.kind === agent.kind
                const missing = !c.installed && !on
                return (
                  <button
                    key={c.kind}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    disabled={saving || missing}
                    onClick={() => void pick(c.kind)}
                    className={cn(
                      "flex cursor-pointer flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-60",
                      on ? "border-primary bg-primary/5" : "hover:bg-muted",
                    )}
                  >
                    <span className="flex w-full items-center gap-2 font-medium">
                      {(() => {
                        const Mark = AGENT_MARKS[c.kind]
                        return <Mark className="size-5 shrink-0" />
                      })()}
                      {c.label}
                      {on ? <Badge className="ml-auto">In use</Badge> : missing ? <Badge variant="outline" className="ml-auto">Not on this Mac</Badge> : null}
                    </span>
                    <span className="text-xs text-muted-foreground">{c.note}</span>
                  </button>
                )
              })}
            </div>
            {agent.kind !== "hermes" && !agent.connected ? (
              <FieldDescription>The stack has not given this page the pipeline's address yet: restart it with otium start.</FieldDescription>
            ) : null}
          </Field>
          {agent.options ? (
            <>
              <Field>
                <FieldLabel htmlFor="agent-model">Model</FieldLabel>
                <div className="flex gap-2">
                  <Input id="agent-model" list="agent-models" value={model} placeholder="the agent's own default" onChange={(e) => setModel(e.target.value)} disabled={saving} />
                  <datalist id="agent-models">{agent.options.models.map((m) => <option key={m} value={m} />)}</datalist>
                  <Button variant="outline" disabled={saving || model === agent.model} onClick={() => void saveModel({ agentModel: model })}>Save</Button>
                </div>
                <FieldDescription>Leave empty to keep the model you set in {current?.label}. Type a full model id if it is not in the list.</FieldDescription>
              </Field>
              <Field>
                <FieldLabel>Reasoning effort</FieldLabel>
                <ToggleGroup value={[agent.effort]} onValueChange={(v: string[]) => void saveModel({ agentEffort: v[0] ?? "" })} variant="outline" aria-label="Reasoning effort" disabled={saving} className="flex-wrap">
                  <ToggleGroupItem value="">Default</ToggleGroupItem>
                  {agent.options.efforts.map((e) => <ToggleGroupItem key={e} value={e}>{e}</ToggleGroupItem>)}
                </ToggleGroup>
                <FieldDescription>Only the values {current?.label} documents. A higher effort thinks longer and uses more of your quota.</FieldDescription>
              </Field>
            </>
          ) : agent.kind === "hermes" ? (
            <FieldDescription>Hermes uses the model set under Model on this page (the endpoint's own list).</FieldDescription>
          ) : null}
        </FieldGroup>
        <Separator />
        <OwnAgent agent={agent} />
    </div>
  )
}


/** The last part of a path: the file a setting lives in, with the full path on hover. */
function fileName(path: string): string {
  return path.split("/").pop() || path
}
