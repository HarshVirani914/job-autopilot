// Agents: the harnesses on this Mac, whether Otium's plugin is in each, whether it connects and
// when each last worked. Owns the page; installing changes only the harness's own plugin files
// and no model is chosen here.

import { useState } from "react"
import { BotIcon, CircleCheckIcon, CircleXIcon, PlugZapIcon, TriangleAlertIcon } from "lucide-react"
import type { ComponentType, SVGProps } from "react"

import { ClaudeCodeMark, CodexMark, OpenCodeMark } from "@/components/agent-icons"
import { Confirm } from "@/components/confirm"
import { NoticeAlert, PageHeader, clock, errorText, type Notice } from "@/components/frame"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { core, type HarnessRow, type ScheduleRow } from "@/core/api"
import { Choice } from "@/components/choice"
import { TimePicker } from "@/components/time-picker"
import { Switch } from "@/components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { usePoll } from "@/lib/use-poll"

const MARKS: Record<string, ComponentType<SVGProps<SVGSVGElement>>> = { claude: ClaudeCodeMark, codex: CodexMark, opencode: OpenCodeMark, hermes: BotIcon }

const ABOUT: Record<string, string> = {
  claude: "Adds the plugin otium with Claude Code's own commands. Nothing else of Claude Code is changed.",
  codex: "Copies the skills otium-run and apply to ~/.agents/skills and adds two servers with codex mcp add. Nothing else of Codex is changed.",
  opencode: "Copies the skills otium-run and apply to ~/.agents/skills and shows the entry to add to your opencode.json, which Otium does not write.",
}

const KINDS: Record<string, string> = { run_started: "started a run", run_stopped: "stopped a run", run_resumed: "resumed a run", run_closed: "closed a run" }

export function AgentsPage() {
  const list = usePoll(core.harnesses, 15000)
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  /** What each harness answered when asked whether it connects. */
  const [checked, setChecked] = useState<Record<string, { connects: boolean | null; said: string }>>({})

  const act = async (harness: string, work: () => Promise<string | void>) => {
    setBusy(harness)
    setNotice(null)
    try {
      const said = await work()
      if (said) setNotice({ tone: "info", title: "Done", text: said })
      await list.refresh()
    } catch (error) {
      setNotice({ tone: "error", title: "That did not work", text: errorText(error) })
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <PageHeader title="Agents">The agents on this Mac that can work a run through Otium's tools. Installing adds Otium's skills and the address of its tools to that agent, and nothing else; you choose the model in the agent itself.</PageHeader>
      <NoticeAlert notice={notice ?? (list.error ? { tone: "error", title: "Could not look at your agents", text: list.error } : null)} />
      {!list.data && !list.error ? <Skeleton className="h-64" /> : null}
      <div className="grid gap-4 md:grid-cols-2">
        {list.data?.harnesses.map((h) => (
          <HarnessCard key={h.harness} h={h} busy={busy === h.harness} checked={checked[h.harness]} act={(work) => act(h.harness, work)} onChecked={(c) => setChecked((all) => ({ ...all, [h.harness]: c }))} />
        ))}
      </div>
      {list.data ? <SchedulePanel harnesses={list.data.harnesses} act={act} /> : null}
    </div>
  )
}

const WEEK = [["mon", "Mon"], ["tue", "Tue"], ["wed", "Wed"], ["thu", "Thu"], ["fri", "Fri"], ["sat", "Sat"], ["sun", "Sun"]] as const

/** Which harness starts a run by itself, on which days and when; launchd does the starting. */
function SchedulePanel({ harnesses, act }: { harnesses: HarnessRow[]; act: (harness: string, work: () => Promise<string | void>) => Promise<void> }) {
  const schedule = usePoll(core.schedule, 15000)
  const ready = harnesses.filter((h) => (h.harness === "claude" || h.harness === "codex") && h.found && h.installed)
  const now = schedule.data?.schedule ?? null
  const [harness, setHarness] = useState("")
  const [days, setDays] = useState<string[]>(["mon", "tue", "wed", "thu", "fri"])
  const [time, setTime] = useState("22:30")
  const [dry, setDry] = useState(true)
  const chosen = harness || now?.harness || ready[0]?.harness || ""
  const change = (work: () => Promise<string | void>) => act("schedule", async () => { const said = await work(); await schedule.refresh(); return said })
  return (
    <Card>
      <CardHeader>
        <CardTitle>Start a run by itself</CardTitle>
        <CardDescription>macOS starts the agent you pick on the days and at the time you choose, and the agent works a run. Your Mac must be awake then. A Hermes schedule set with `otium schedule` is separate and not touched.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 text-sm">
        {now ? <Current now={now} /> : <p className="text-muted-foreground">No run starts by itself.</p>}
        {ready.length === 0 ? (
          <p className="text-muted-foreground">Install the plugin into Claude Code or Codex above first.</p>
        ) : (
          <div className="flex flex-wrap items-end gap-4">
            <Choice id="schedule-agent" label="Agent" className="w-40" value={chosen} options={ready.map((h) => ({ value: h.harness, label: h.label }))} onChange={setHarness} />
            <ToggleGroup multiple value={days} onValueChange={(v: string[]) => setDays(v)} variant="outline" aria-label="Days">
              {WEEK.map(([id, label]) => <ToggleGroupItem key={id} value={id} className="aria-pressed:bg-primary aria-pressed:text-primary-foreground">{label}</ToggleGroupItem>)}
            </ToggleGroup>
            <TimePicker id="schedule-time" label="Start time" value={time} onChange={setTime} />
            <label className="flex items-center gap-2">
              <Switch checked={dry} onCheckedChange={setDry} aria-label="Dry run" />
              Dry run, nothing is submitted
            </label>
          </div>
        )}
      </CardContent>
      <CardFooter className="flex flex-wrap gap-2">
        {ready.length > 0 ? (
          <Button disabled={days.length === 0 || !chosen} onClick={() => void change(async () => { await core.setSchedule({ harness: chosen, days, time, dry_run: dry }); return `A ${dry ? "dry " : ""}run starts ${days.join(", ")} at ${time}.` })}>
            {now ? "Change the schedule" : "Set the schedule"}
          </Button>
        ) : null}
        {now ? (
          <Confirm title="Stop starting runs by itself?" about="Removes the job from launchd. Runs you start yourself are not affected." confirm="Remove" onConfirm={() => void change(async () => { await core.removeSchedule(); return "No run starts by itself now." })}>
            <Button variant="outline">Remove</Button>
          </Confirm>
        ) : null}
      </CardFooter>
    </Card>
  )
}

function Current({ now }: { now: ScheduleRow }) {
  const last = now.lastStart
  return (
    <div className="flex flex-col gap-2">
      <p>
        <span className="font-medium">{now.harness === "claude" ? "Claude Code" : "Codex"}</span> starts a {now.dryRun ? "dry " : ""}run on {now.days.join(", ")} at {now.time}.
      </p>
      {last ? (
        last.ok ? (
          <p className="text-muted-foreground">Last start {clock(last.at)}: the agent ended normally.</p>
        ) : (
          <Alert variant="destructive">
            <AlertTitle>The last start failed ({clock(last.at)}, exit {last.exit})</AlertTitle>
            <AlertDescription>
              <pre className="max-h-48 overflow-auto text-xs whitespace-pre-wrap">{last.log || "It wrote nothing to its log."}</pre>
            </AlertDescription>
          </Alert>
        )
      ) : (
        <p className="text-muted-foreground">It has not started yet.</p>
      )}
    </div>
  )
}

function HarnessCard({ h, busy, checked, act, onChecked }: { h: HarnessRow; busy: boolean; checked?: { connects: boolean | null; said: string }; act: (work: () => Promise<string | void>) => Promise<void>; onChecked: (c: { connects: boolean | null; said: string }) => void }) {
  const Mark = MARKS[h.harness] ?? BotIcon
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Mark className="size-5 shrink-0" />
          {h.label}
          {!h.found ? <Badge variant="outline">Not on this Mac</Badge> : h.installable ? <Badge variant={h.installed ? "secondary" : "outline"}>{h.installed ? "Plugin installed" : "Plugin not installed"}</Badge> : null}
        </CardTitle>
        <CardDescription>{h.lastRun ? `Last worked ${clock(h.lastRun.at)}: ${KINDS[h.lastRun.kind] ?? h.lastRun.kind.replaceAll("_", " ")}.` : "Has not given Otium a command yet."}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        {h.note ? <p className="text-muted-foreground">{h.note}</p> : null}
        {h.ownBrowsers.length > 0 ? (
          <Alert>
            <TriangleAlertIcon />
            <AlertTitle>It has a browser tool of its own</AlertTitle>
            <AlertDescription>{h.ownBrowsers.join(", ")}. Otium's skills say to use only Otium's browser for a job page, but the agent can still reach for its own. Remove it from this agent while it works a run.</AlertDescription>
          </Alert>
        ) : null}
        {checked ? (
          <p className="flex items-start gap-2" role="status">
            {checked.connects === true ? <CircleCheckIcon className="mt-0.5 size-4 shrink-0 text-success" /> : checked.connects === false ? <CircleXIcon className="mt-0.5 size-4 shrink-0 text-destructive" /> : null}
            <span>{checked.said.replace(/^[✔✘]\s*/, "")}</span>
          </p>
        ) : null}
      </CardContent>
      {h.found && h.installable ? (
        <CardFooter className="flex flex-wrap gap-2">
          <Confirm
            title={`${h.installed ? "Install again into" : "Install into"} ${h.label}?`}
            about={ABOUT[h.harness] ?? ""}
            confirm={h.installed ? "Install again" : "Install"}
            onConfirm={() => void act(async () => `${h.label} has the plugin. ${(await core.installPlugin(h.harness)).notes.join(" ")}`)}
          >
            <Button disabled={busy}>
              {busy ? <Spinner data-icon="inline-start" /> : null}
              {h.installed ? "Install again" : "Install"}
            </Button>
          </Confirm>
          {h.installed ? (
            <>
              <Button variant="outline" disabled={busy} onClick={() => void act(async () => onChecked(await core.checkHarness(h.harness)))}>
                <PlugZapIcon data-icon="inline-start" />
                Check the connection
              </Button>
              <Confirm title={`Remove the plugin from ${h.label}?`} about="Takes out what the install added and nothing else." confirm="Remove" onConfirm={() =>
                  void act(async () => {
                    await core.removePlugin(h.harness)
                    return `${h.label} no longer has the plugin.`
                  })
                }>
                <Button variant="ghost" disabled={busy}>Remove</Button>
              </Confirm>
            </>
          ) : null}
        </CardFooter>
      ) : null}
    </Card>
  )
}
