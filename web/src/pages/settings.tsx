// Settings: one page for everything a user may change, in sections down a list on the left. Each
// section saves to Otium's settings through a validated route, so a refused change saves nothing.
// Most sections are drawn from the settings' own definitions (settings-topics.tsx); the agent,
// model and mailbox have pages of their own. Secrets are written to the Keychain and never shown again.

import { useEffect, useState, type ComponentType, type SVGProps } from "react"
import { FeatherIcon } from "lucide-react"

import { control, type AgentKind, type SettingsView } from "@/api"
import { AntigravityMark, ClaudeCodeMark, CodexMark } from "@/components/agent-icons"
import { NoticeAlert, PageHeader, errorText, type Notice } from "@/components/frame"
import { ChangesPage } from "@/pages/settings-changes"
import { SecretsPage } from "@/pages/settings-secrets"
import { TopicsForm } from "@/pages/settings-topics"
import { MailPage } from "@/pages/mail-settings"
import { OwnAgent } from "@/pages/own-agent"
import { ModelPage } from "@/pages/model-settings"
import { VaultPage } from "@/morning/vault"
import { SETTINGS_SECTIONS } from "@/routes"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Separator } from "@/components/ui/separator"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { cn } from "cn"
import { usePoll } from "@/lib/use-poll"

const AGENT_MARKS: Record<AgentKind, ComponentType<SVGProps<SVGSVGElement>>> = { hermes: FeatherIcon, claude: ClaudeCodeMark, antigravity: AntigravityMark, codex: CodexMark }

export function SettingsPage({ tab }: { tab?: string }) {
  const kind = SETTINGS_SECTIONS.some((x) => x.id === tab) ? tab! : "search"
  const section = SETTINGS_SECTIONS.find((x) => x.id === kind)!
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Settings">Everything you can change, kept by Otium and checked before it is saved. A change to a run applies from the next run; what needs a restart says so.</PageHeader>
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
          {section.topics ? <TopicsForm key={kind} topics={section.topics} /> : null}
          {kind === "agent" ? <AgentPage /> : null}
          {kind === "model" ? <ModelPage /> : null}
          {kind === "mailbox" ? <MailPage /> : null}
          {kind === "vault" ? <VaultPage /> : null}
          {kind === "secrets" ? <SecretsPage /> : null}
          {kind === "changes" ? <ChangesPage /> : null}
        </div>
      </div>
    </div>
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
