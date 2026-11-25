// Settings: what to search for and how much, when runs may work and how fast, with the mail
// and model shown as they are set. Secrets never come here: the mailbox password and the model
// key live in the Keychain and change with `job-autopilot init mail` and `init model`.

import { useEffect, useState, type ReactNode } from "react"
import { SaveIcon } from "lucide-react"

import { chat, control, type AgentKind, type KeyProvider, type KeysView, type SettingsChange, type SettingsView } from "@/api"
import { Frame, NoticeAlert, Well, errorText, type Notice } from "@/components/frame"
import { VaultPage } from "@/morning"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { Separator } from "@/components/ui/separator"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { usePoll } from "@/lib/use-poll"

const SITE_LABELS: Record<string, string> = { linkedin: "LinkedIn", xing: "XING", stepstone: "StepStone", indeed: "Indeed" }
const MAIL_LABELS: Record<string, string> = { imap: "IMAP mailbox", mailflare: "Mailflare", none: "None: no mail is read" }

export function SettingsPage({ tab }: { tab?: string }) {
  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">Settings</h1>
        <p className="max-w-prose text-sm text-muted-foreground">Changes are saved to your search.yml and pipeline.yml, with their comments kept, and apply from the next night.</p>
      </header>
      <Tabs defaultValue={tab && ["search", "connections", "vault"].includes(tab) ? tab : "search"}>
        <TabsList>
          <TabsTrigger value="search">Search and nights</TabsTrigger>
          <TabsTrigger value="connections">Agent, mail and model</TabsTrigger>
          <TabsTrigger value="vault">Portal accounts</TabsTrigger>
        </TabsList>
        <TabsContent value="search" className="mt-4">
          <SearchAndNights />
        </TabsContent>
        <TabsContent value="connections" className="mt-4">
          <Connections />
        </TabsContent>
        <TabsContent value="vault" className="mt-4 max-w-4xl">
          <VaultPage />
        </TabsContent>
      </Tabs>
    </div>
  )
}

const lines = (v: string) => v.split(/[\n,]/).map((s) => s.trim()).filter(Boolean)

function SearchAndNights() {
  const settings = usePoll(control.settings, 0)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<Notice>(null)
  useEffect(() => {
    if (settings.data) setDraft(toDraft(settings.data))
  }, [settings.data])

  if (!settings.data || !draft) return settings.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the settings", text: settings.error }} /> : <Skeleton className="h-96" />
  const s = settings.data
  const set = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch })

  const save = async () => {
    setSaving(true)
    try {
      const change: SettingsChange = {
        search: { titles: { en: lines(draft.titlesEn), de: lines(draft.titlesDe) }, batchSize: Number(draft.batchSize) },
        pipeline: {
          runWindow: { enabled: draft.windowOn, start: draft.windowStart, end: draft.windowEnd },
          pacing: { minGapSeconds: Number(draft.minGap), maxGapSeconds: Number(draft.maxGap) },
          caps: Object.fromEntries(Object.entries(draft.caps).map(([site, v]) => [site, { applications: v === "" ? null : Number(v) }])),
          maxRounds: Number(draft.maxRounds),
        },
      }
      if (s.search.error) delete change.search
      if (s.pipeline.error) delete change.pipeline
      await control.saveSettings(change)
      setNotice({ tone: "info", title: "Saved", text: "The next night uses these settings." })
      await settings.refresh()
    } catch (e) {
      setNotice({ tone: "error", title: "Nothing was saved", text: errorText(e) })
    } finally {
      setSaving(false)
    }
  }

  return (
    <form
      className="flex max-w-4xl flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <NoticeAlert notice={notice} />
      <Frame title="What to search for" aside={<code title={s.search.path} className="truncate font-mono text-xs">{fileName(s.search.path)}</code>}>
        <Well>
          {s.search.error ? (
            <p className="text-sm text-destructive">{s.search.error}</p>
          ) : (
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="titles-en">Job titles and topics</FieldLabel>
                <Textarea id="titles-en" rows={4} className="max-h-72" value={draft.titlesEn} onChange={(e) => set({ titlesEn: e.target.value })} />
                <FieldDescription>One per line. A posting must match one of them to be considered.</FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="titles-de">The same in German</FieldLabel>
                <Textarea id="titles-de" rows={3} className="max-h-48" value={draft.titlesDe} onChange={(e) => set({ titlesDe: e.target.value })} />
              </Field>
              <Field className="max-w-40">
                <FieldLabel htmlFor="batch">Jobs a night</FieldLabel>
                <Input id="batch" type="number" min={1} max={100} value={draft.batchSize} onChange={(e) => set({ batchSize: e.target.value })} />
              </Field>
              <FieldDescription>Places, exclusions and scoring are in the same file; edit them there.</FieldDescription>
            </FieldGroup>
          )}
        </Well>
      </Frame>

      <Frame title="How a night runs" aside={<code title={s.pipeline.path} className="truncate font-mono text-xs">{fileName(s.pipeline.path)}</code>}>
        <Well>
          {s.pipeline.error ? (
            <p className="text-sm text-destructive">{s.pipeline.error}</p>
          ) : (
            <FieldGroup>
              <Field orientation="horizontal">
                <Switch id="window" checked={draft.windowOn} onCheckedChange={(v) => set({ windowOn: v })} />
                <FieldLabel htmlFor="window">Work only between set hours</FieldLabel>
              </Field>
              <div className="flex flex-wrap gap-4">
                <Field className="w-32" data-disabled={!draft.windowOn || undefined}>
                  <FieldLabel htmlFor="w-start">From</FieldLabel>
                  <Input id="w-start" type="time" disabled={!draft.windowOn} value={draft.windowStart} onChange={(e) => set({ windowStart: e.target.value })} />
                </Field>
                <Field className="w-32" data-disabled={!draft.windowOn || undefined}>
                  <FieldLabel htmlFor="w-end">Until</FieldLabel>
                  <Input id="w-end" type="time" disabled={!draft.windowOn} value={draft.windowEnd} onChange={(e) => set({ windowEnd: e.target.value })} />
                </Field>
              </div>
              <FieldDescription>Outside these hours a running night stops, and its unfinished jobs carry over to the next one.</FieldDescription>
              <div className="flex flex-wrap gap-4">
                <Field className="w-40">
                  <FieldLabel htmlFor="min-gap">Shortest pause (s)</FieldLabel>
                  <Input id="min-gap" type="number" min={0} value={draft.minGap} onChange={(e) => set({ minGap: e.target.value })} />
                </Field>
                <Field className="w-40">
                  <FieldLabel htmlFor="max-gap">Longest pause (s)</FieldLabel>
                  <Input id="max-gap" type="number" min={0} value={draft.maxGap} onChange={(e) => set({ maxGap: e.target.value })} />
                </Field>
                <Field className="w-40">
                  <FieldLabel htmlFor="rounds">Search rounds</FieldLabel>
                  <Input id="rounds" type="number" min={1} max={20} value={draft.maxRounds} onChange={(e) => set({ maxRounds: e.target.value })} />
                </Field>
              </div>
              <FieldDescription>Between two actions on a site the agent waits a random time between the two pauses, as a person would.</FieldDescription>
              <fieldset className="flex flex-col gap-3">
                <legend className="mb-2 text-sm font-medium">Applications on a job board, per night</legend>
                <div className="flex flex-wrap gap-4">
                  {Object.keys(draft.caps).map((site) => (
                    <Field key={site} className="w-32">
                      <FieldLabel htmlFor={`cap-${site}`}>{SITE_LABELS[site] ?? site}</FieldLabel>
                      <Input id={`cap-${site}`} type="number" min={0} placeholder="no limit" value={draft.caps[site]} onChange={(e) => set({ caps: { ...draft.caps, [site]: e.target.value } })} />
                    </Field>
                  ))}
                </div>
                <FieldDescription>Only the boards' own forms count. Empty means no limit. Applications on a company's own page count against nothing.</FieldDescription>
              </fieldset>
            </FieldGroup>
          )}
        </Well>
      </Frame>

      <div className="flex gap-2">
        <Button type="submit" disabled={saving}>
          {saving ? <Spinner data-icon="inline-start" /> : <SaveIcon data-icon="inline-start" />}
          Save settings
        </Button>
        <Button type="button" variant="ghost" disabled={saving} onClick={() => setDraft(toDraft(s))}>
          Undo changes
        </Button>
      </div>
    </form>
  )
}

function Connections() {
  const settings = usePoll(control.settings, 0)
  const s = settings.data
  if (!s) return settings.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the settings", text: settings.error }} /> : <Skeleton className="h-48" />
  return (
    <div className="grid max-w-4xl gap-5 md:grid-cols-2">
      <Frame title="Mailbox">
        <Well className="flex flex-col gap-3 text-sm">
          <Row label="Reads">{MAIL_LABELS[s.mail.provider] ?? s.mail.provider}</Row>
          <Row label="Account address">{s.mail.address ?? "none: no portal accounts are made"}</Row>
          <ChangeWith command="job-autopilot init mail" />
        </Well>
      </Frame>
      <Frame title="Model">
        <Well className="flex flex-col gap-3 text-sm">
          <Row label="Endpoint">{s.model.api ?? "not set"}</Row>
          <Row label="Models">{s.model.models.join(", ") || "not set"}</Row>
          <Row label="Screenshots">{s.model.visionModels.join(", ") || "none"}</Row>
          <p className="text-muted-foreground">Hermes uses this model. Claude Code, Gemini CLI and Codex use your own account with them.</p>
          <ChangeWith command="job-autopilot init model" />
        </Well>
      </Frame>
      <AgentFrame agent={s.agent} onSaved={settings.refresh} />
      <KeysFrame />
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
  const current = agent.choices.find((c) => c.kind === agent.kind)
  const token = agent.tokenFile ? `$(cat '${agent.tokenFile}')` : "<the pipeline token>"
  const pipe = agent.pipelineUrl ?? "http://127.0.0.1:8930/mcp"
  const browser = agent.browserUrl ?? "http://127.0.0.1:8932/mcp"
  return (
    <Frame title="Agent" className="md:col-span-2">
      <Well className="flex flex-col gap-4 text-sm">
        <NoticeAlert notice={notice} />
        <FieldGroup className="gap-3">
          <Field>
            <FieldLabel>Starts from the dashboard run in</FieldLabel>
            <ToggleGroup value={[agent.kind]} onValueChange={(v: string[]) => v[0] && void pick(v[0] as AgentKind)} variant="outline" aria-label="Agent" disabled={saving} className="flex-wrap">
              {agent.choices.map((c) => (
                <ToggleGroupItem key={c.kind} value={c.kind} disabled={!c.installed && c.kind !== agent.kind}>
                  {c.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <FieldDescription>
              {current?.note} {agent.choices.some((c) => !c.installed) ? `Not on this Mac: ${agent.choices.filter((c) => !c.installed).map((c) => c.label).join(", ")}.` : ""}
              {agent.kind !== "hermes" && !agent.connected ? " The stack has not given this page the pipeline's address yet: restart it with scripts/autopilot.sh up." : ""}
            </FieldDescription>
          </Field>
        </FieldGroup>
        <Separator />
        <div className="flex flex-col gap-2">
          <h3 className="font-medium">Or run a night from an agent's own app</h3>
          <p className="text-muted-foreground">
            Connect two MCP servers to the agent (Claude Code, Claude Desktop, Gemini CLI, Codex, Cursor or any other), then ask it to start tonight's dry run. It reads how from the pipeline itself, and the night shows here like any other, with the agent's name on it.
          </p>
          <Row label="Pipeline">
            <code className="font-mono text-xs">{pipe}</code>, header <code className="font-mono text-xs">Authorization: Bearer</code> and the token
          </Row>
          <Row label="Browser">
            <code className="font-mono text-xs">{browser}</code>
          </Row>
          <p className="text-muted-foreground">For Claude Code, in a terminal:</p>
          <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs text-foreground">
            {`claude mcp add --transport http job_autopilot ${pipe} --header "Authorization: Bearer ${token}"\nclaude mcp add --transport http browser ${browser}`}
          </pre>
          <p className="text-muted-foreground">
            {agent.tokenFile
              ? "The token in that file lasts while the on-demand stack is installed."
              : "This stack makes a new token every time it starts, so an app connected by hand loses access at the next start. Install the on-demand stack (scripts/autopilot.sh on-demand install) for a token that lasts."}
          </p>
        </div>
      </Well>
    </Frame>
  )
}

/**
 * API keys for the dashboard chat's models. Each goes into the Keychain; the page only ever
 * learns whether one is set. Without a key the chat runs in an agent on this Mac instead.
 */
function KeysFrame() {
  const [keys, setKeys] = useState<KeysView | null>(null)
  const [drafts, setDrafts] = useState<Partial<Record<KeyProvider, string>>>({})
  const [saving, setSaving] = useState<KeyProvider | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  useEffect(() => {
    chat
      .keys()
      .then(setKeys)
      .catch((e: unknown) => setNotice({ tone: "error", title: "Could not read the keys", text: errorText(e) }))
  }, [])
  const save = async (provider: KeyProvider, key: string | null, label: string) => {
    setSaving(provider)
    try {
      setKeys(await chat.setKey(provider, key))
      setDrafts((d) => ({ ...d, [provider]: "" }))
      setNotice({
        tone: "info",
        title: key ? `${label} key saved` : `${label} key removed`,
        text: key ? `It is in the Keychain. The chat can use ${label}'s models now.` : `The chat no longer offers ${label}'s models.`,
      })
    } catch (e) {
      setNotice({ tone: "error", title: "The key did not change", text: errorText(e) })
    } finally {
      setSaving(null)
    }
  }
  return (
    <Frame title="API keys for the chat" className="md:col-span-2">
      <Well className="flex flex-col gap-4 text-sm">
        <p className="text-muted-foreground">
          Optional. With a key, the chat can use that provider's models directly. Without one, it runs in Claude Code, Gemini CLI, Codex or Hermes on this Mac, on the login you
          already have. Keys go into the Keychain; this page never shows them again.
        </p>
        <NoticeAlert notice={notice} />
        {keys ? (
          <FieldGroup className="gap-4">
            {keys.providers.map((p) => {
              const draft = drafts[p.provider] ?? ""
              return (
                <Field key={p.provider}>
                  <FieldLabel htmlFor={`key-${p.provider}`} className="flex items-center gap-2">
                    {p.label}
                    <Badge variant={p.set ? "secondary" : "outline"}>{p.set ? "Key set" : "No key"}</Badge>
                  </FieldLabel>
                  <form
                    className="flex flex-wrap gap-2"
                    onSubmit={(e) => {
                      e.preventDefault()
                      if (draft.trim()) void save(p.provider, draft.trim(), p.label)
                    }}
                  >
                    <Input
                      id={`key-${p.provider}`}
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={p.set ? "Paste a new key to replace it" : "Paste the key"}
                      value={draft}
                      onChange={(e) => setDrafts((d) => ({ ...d, [p.provider]: e.target.value }))}
                      className="min-w-0 flex-1 font-mono"
                    />
                    <Button type="submit" variant="outline" disabled={!draft.trim() || saving !== null}>
                      {saving === p.provider ? <Spinner data-icon="inline-start" /> : null}
                      Save
                    </Button>
                    {p.set ? (
                      <Button type="button" variant="ghost" disabled={saving !== null} onClick={() => void save(p.provider, null, p.label)}>
                        Remove
                      </Button>
                    ) : null}
                  </form>
                </Field>
              )
            })}
          </FieldGroup>
        ) : (
          <Skeleton className="h-32" />
        )}
        <p className="text-muted-foreground">LISA needs no key here: the chat reaches it through the stack, as Hermes does.</p>
      </Well>
    </Frame>
  )
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[8rem_minmax(0,1fr)] gap-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="break-words">{children}</span>
    </div>
  )
}

function ChangeWith({ command }: { command: string }) {
  return (
    <p className="text-muted-foreground">
      Keys and passwords stay in the Keychain. Change them in a terminal: <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">{command}</code>
    </p>
  )
}

interface Draft {
  titlesEn: string
  titlesDe: string
  batchSize: string
  windowOn: boolean
  windowStart: string
  windowEnd: string
  minGap: string
  maxGap: string
  maxRounds: string
  caps: Record<string, string>
}

function toDraft(s: SettingsView): Draft {
  return {
    titlesEn: s.search.titles.en.join("\n"),
    titlesDe: s.search.titles.de.join("\n"),
    batchSize: String(s.search.batchSize ?? 15),
    windowOn: s.pipeline.runWindow.enabled,
    windowStart: s.pipeline.runWindow.start,
    windowEnd: s.pipeline.runWindow.end,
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
