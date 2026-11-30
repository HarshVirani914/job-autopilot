// Settings: one screen per topic. Model and mailbox have their own files; this one holds the
// search, the limits and the agent. Secrets are written to the Keychain and never shown again.

import { useEffect, useState, type ComponentType, type SVGProps } from "react"
import { FeatherIcon, SaveIcon } from "lucide-react"

import { control, type AgentKind, type SettingsChange, type SettingsView } from "@/api"
import { AntigravityMark, ClaudeCodeMark, CodexMark } from "@/components/agent-icons"
import { Frame, NoticeAlert, PageHeader, Well, errorText, type Notice } from "@/components/frame"
import { MailPage } from "@/pages/mail-settings"
import { OwnAgent } from "@/pages/own-agent"
import { ModelPage } from "@/pages/model-settings"
import { TagInput } from "@/components/tag-input"
import { VaultPage } from "@/morning/vault"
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

const SITE_LABELS: Record<string, string> = { linkedin: "LinkedIn", xing: "XING", stepstone: "StepStone", indeed: "Indeed" }

const PAGES: Record<string, { title: string; about: string }> = {
  model: { title: "Model", about: "The model the agent thinks with: where it runs, which model, and the key." },
  mailbox: { title: "Mailbox", about: "Where verification mails are read, and the addresses the agent signs up to portals with." },
  agent: { title: "Agent", about: "Which agent runs a night when you press Start, and how to connect an agent's own app." },
  search: { title: "Search", about: "What jobs to look for. Saved to search.yml with its comments kept, and used from the next night." },
  limits: { title: "Limits", about: "How fast it works and how many applications each job board gets in 24 hours. Saved to pipeline.yml and used from the next run." },
  notifications: { title: "Notifications", about: "Silent mode: for when you run Otium while you sleep or are out. Nothing pings you, and what happened is told once when it ends." },
  vault: { title: "Portal accounts", about: "The logins the agent made or was given for job portals. The passwords stay encrypted on this Mac." },
}

export function SettingsPage({ tab }: { tab?: string }) {
  const kind = tab && PAGES[tab] ? tab : "search"
  const page = PAGES[kind]!
  return (
    <div className="flex flex-col gap-5">
      <PageHeader title={page.title}>{page.about}</PageHeader>
      {kind === "model" ? <ModelPage /> : null}
      {kind === "mailbox" ? <MailPage /> : null}
      {kind === "agent" ? <AgentPage /> : null}
      {kind === "search" ? <SearchForm /> : null}
      {kind === "limits" ? <LimitsForm /> : null}
      {kind === "notifications" ? <NotificationsForm /> : null}
      {kind === "vault" ? <div className="max-w-4xl"><VaultPage /></div> : null}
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

function SaveBar({ saving, onUndo }: { saving: boolean; onUndo: () => void }) {
  return (
    <div className="flex gap-2">
      <Button type="submit" disabled={saving}>
        {saving ? <Spinner data-icon="inline-start" /> : <SaveIcon data-icon="inline-start" />}
        Save
      </Button>
      <Button type="button" variant="ghost" disabled={saving} onClick={onUndo}>
        Undo changes
      </Button>
    </div>
  )
}

function SearchForm() {
  const { settings, saving, notice, save } = useSettingsSave()
  const s = settings.data
  const [en, setEn] = useState<string[]>([])
  const [de, setDe] = useState<string[]>([])
  const [skip, setSkip] = useState<string[]>([])
  const [batch, setBatch] = useState("15")
  const load = (v: SettingsView) => {
    setEn(v.search.titles.en)
    setDe(v.search.titles.de)
    setSkip(v.search.exclusions)
    setBatch(String(v.search.batchSize ?? 15))
  }
  useEffect(() => {
    if (s) load(s)
  }, [s])
  if (!s) return settings.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the settings", text: settings.error }} /> : <Skeleton className="h-96" />
  if (s.search.error) return <NoticeAlert notice={{ tone: "error", title: "search.yml cannot be read", text: s.search.error }} />
  return (
    <form
      className="flex max-w-3xl flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault()
        void save({ search: { titles: { en, de }, exclusions: skip, batchSize: Number(batch) } })
      }}
    >
      <NoticeAlert notice={notice} />
      <Frame title="Job titles and topics" aside={<code title={s.search.path} className="truncate font-mono text-xs">{fileName(s.search.path)}</code>}>
        <Well>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="titles-en">English</FieldLabel>
              <TagInput id="titles-en" value={en} onChange={setEn} placeholder="Add a title or topic and press Enter" />
              <FieldDescription>A posting must match one of these to be considered. Paste a list to add many at once.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="titles-de">German</FieldLabel>
              <TagInput id="titles-de" value={de} onChange={setDe} placeholder="The same in German" />
            </Field>
          </FieldGroup>
        </Well>
      </Frame>
      <Frame title="Leave out">
        <Well>
          <Field>
            <FieldLabel htmlFor="exclusions">Words that rule a posting out</FieldLabel>
            <TagInput id="exclusions" value={skip} onChange={setSkip} placeholder="Senior, Java, Manager ..." />
            <FieldDescription>A posting with one of these in its title is skipped.</FieldDescription>
          </Field>
        </Well>
      </Frame>
      <Frame title="Per night">
        <Well>
          <Field className="max-w-40">
            <FieldLabel htmlFor="batch">Jobs a night</FieldLabel>
            <Input id="batch" type="number" min={1} max={100} value={batch} onChange={(e) => setBatch(e.target.value)} />
            <FieldDescription>How many jobs one night picks. Places and scoring are in search.yml; edit them there.</FieldDescription>
          </Field>
        </Well>
      </Frame>
      <SaveBar saving={saving} onUndo={() => load(s)} />
    </form>
  )
}

function LimitsForm() {
  const { settings, saving, notice, save } = useSettingsSave()
  const s = settings.data
  const [d, setD] = useState<Draft | null>(null)
  useEffect(() => {
    if (s) setD(toDraft(s))
  }, [s])
  if (!s || !d) return settings.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the settings", text: settings.error }} /> : <Skeleton className="h-96" />
  if (s.pipeline.error) return <NoticeAlert notice={{ tone: "error", title: "pipeline.yml cannot be read", text: s.pipeline.error }} />
  const set = (patch: Partial<Draft>) => setD({ ...d, ...patch })
  return (
    <form
      className="flex max-w-3xl flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault()
        void save({
          pipeline: {
            pacing: { minGapSeconds: Number(d.minGap), maxGapSeconds: Number(d.maxGap) },
            caps: Object.fromEntries(Object.entries(d.caps).map(([site, v]) => [site, { applications: v === "" ? null : Number(v) }])),
            maxRounds: Number(d.maxRounds),
            timezone: d.timezone,
          },
        })
      }}
    >
      <NoticeAlert notice={notice} />
      <Frame title="Time zone" aside={<code title={s.pipeline.path} className="truncate font-mono text-xs">{fileName(s.pipeline.path)}</code>}>
        <Well>
          <Field className="w-56">
            <FieldLabel htmlFor="tz">Time zone</FieldLabel>
            <Input id="tz" placeholder="Europe/Berlin" value={d.timezone} onChange={(e) => set({ timezone: e.target.value })} />
            <FieldDescription>Clock times in these settings, such as a daily start or quiet hours, are read in this time zone. A run can start at any hour.</FieldDescription>
          </Field>
        </Well>
      </Frame>
      <Frame title="How fast it works">
        <Well>
          <FieldGroup>
            <div className="flex flex-wrap gap-4">
              <Field className="w-40">
                <FieldLabel htmlFor="min-gap">Shortest pause (s)</FieldLabel>
                <Input id="min-gap" type="number" min={0} value={d.minGap} onChange={(e) => set({ minGap: e.target.value })} />
              </Field>
              <Field className="w-40">
                <FieldLabel htmlFor="max-gap">Longest pause (s)</FieldLabel>
                <Input id="max-gap" type="number" min={0} value={d.maxGap} onChange={(e) => set({ maxGap: e.target.value })} />
              </Field>
              <Field className="w-40">
                <FieldLabel htmlFor="rounds">Search rounds</FieldLabel>
                <Input id="rounds" type="number" min={1} max={20} value={d.maxRounds} onChange={(e) => set({ maxRounds: e.target.value })} />
              </Field>
            </div>
            <FieldDescription>Between two actions on a site the agent waits a random time between the two pauses, as a person would. More search rounds look further for jobs but take longer.</FieldDescription>
          </FieldGroup>
        </Well>
      </Frame>
      <Frame title="Applications per job board, per 24 hours">
        <Well>
          <FieldGroup>
            <div className="flex flex-wrap gap-4">
              {Object.keys(d.caps).map((site) => (
                <Field key={site} className="w-32">
                  <FieldLabel htmlFor={"cap-" + site}>{SITE_LABELS[site] ?? site}</FieldLabel>
                  <Input id={"cap-" + site} type="number" min={0} placeholder="no limit" value={d.caps[site]} onChange={(e) => set({ caps: { ...d.caps, [site]: e.target.value } })} />
                </Field>
              ))}
            </div>
            <FieldDescription>Only the boards' own forms count. Empty means no limit. Applications on a company's own page count against nothing.</FieldDescription>
          </FieldGroup>
        </Well>
      </Frame>
      <SaveBar saving={saving} onUndo={() => setD(toDraft(s))} />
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
  if (!s) return settings.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the settings", text: settings.error }} /> : <Skeleton className="h-64" />
  if (s.pipeline.error) return <NoticeAlert notice={{ tone: "error", title: "pipeline.yml cannot be read", text: s.pipeline.error }} />
  return (
    <form
      className="flex max-w-3xl flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault()
        void save({ pipeline: { notifications: { silent, quietHours: { enabled: hoursOn, start, end } } } }, "Saved. It takes effect at once; no restart.")
      }}
    >
      <NoticeAlert notice={notice} />
      {s.pipeline.notifications.silentNow ? (
        <NoticeAlert notice={{ tone: "info", title: "Silent right now", text: "Nothing notifies you at the moment. Jobs that need you wait in Needs you." }} />
      ) : null}
      <Frame title="Silent mode" aside={<code title={s.pipeline.path} className="truncate font-mono text-xs">{fileName(s.pipeline.path)}</code>}>
        <Well>
          <FieldGroup>
            <Field orientation="horizontal">
              <Switch id="silent" checked={silent} onCheckedChange={setSilent} />
              <FieldLabel htmlFor="silent">Stay silent until I turn it off</FieldLabel>
            </Field>
            <FieldDescription>
              No macOS notification and no chat message: not for a job that needs you, not for jobs waiting for your approval, not when a run ends. Runs go on, and the Needs you page and the browser banner show everything. When silence ends you get one message that lists what you missed. In a terminal: otium quiet on or otium quiet off.
            </FieldDescription>
          </FieldGroup>
        </Well>
      </Frame>
      <Frame title="Quiet hours">
        <Well>
          <FieldGroup>
            <Field orientation="horizontal">
              <Switch id="hours" checked={hoursOn} onCheckedChange={setHoursOn} />
              <FieldLabel htmlFor="hours">Be silent every day between set hours</FieldLabel>
            </Field>
            <div className="flex flex-wrap gap-4">
              <Field className="w-32" data-disabled={!hoursOn || undefined}>
                <FieldLabel htmlFor="q-start">From</FieldLabel>
                <Input id="q-start" type="time" disabled={!hoursOn} value={start} onChange={(e) => setStart(e.target.value)} />
              </Field>
              <Field className="w-32" data-disabled={!hoursOn || undefined}>
                <FieldLabel htmlFor="q-end">Until</FieldLabel>
                <Input id="q-end" type="time" disabled={!hoursOn} value={end} onChange={(e) => setEnd(e.target.value)} />
              </Field>
            </div>
            <FieldDescription>For example 23:00 to 08:00 while you sleep. The hours may pass midnight and are read in your time zone ({s.pipeline.timezone}), set under Limits.</FieldDescription>
          </FieldGroup>
        </Well>
      </Frame>
      <SaveBar saving={saving} onUndo={() => load(s)} />
    </form>
  )
}

function AgentPage() {
  const settings = usePoll(control.settings, 0)
  const s = settings.data
  if (!s) return settings.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the settings", text: settings.error }} /> : <Skeleton className="h-48" />
  return (
    <div className="max-w-4xl">
      <AgentFrame agent={s.agent} onSaved={settings.refresh} />
    </div>
  )
}

/**
 * Which agent harness a start from the dashboard runs in, and how to run a night from an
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
    <Frame title="Agent" className="md:col-span-2">
      <Well className="flex flex-col gap-4 text-sm">
        <NoticeAlert notice={notice} />
        <FieldGroup className="gap-3">
          <Field>
            <FieldLabel id="agent-label">Which agent runs the night</FieldLabel>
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
      </Well>
    </Frame>
  )
}

interface Draft {
  timezone: string
  minGap: string
  maxGap: string
  maxRounds: string
  caps: Record<string, string>
}

function toDraft(s: SettingsView): Draft {
  return {
    timezone: s.pipeline.timezone,
    minGap: String(s.pipeline.pacing.minGapSeconds),
    maxGap: String(s.pipeline.pacing.maxGapSeconds),
    maxRounds: String(s.pipeline.maxRounds),
    caps: Object.fromEntries(Object.entries(s.pipeline.caps).map(([site, c]) => [site, c.applications === null ? "" : String(c.applications)])),
  }
}

/** The last part of a path: the file a setting lives in, with the full path on hover. */
function fileName(path: string): string {
  return path.split("/").pop() || path
}
