// Run: where the run is, as a phase stepper and a list of its jobs, what it has done, what needs the user, and
// when the next run starts. Start a dry or live run, stop it, resume it, or set the
// daily schedule, all without a terminal.

import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table"
import { TimePicker } from "@/components/time-picker"
import { useState } from "react"
import { InboxIcon, MoonStarIcon, PlayIcon, RotateCwIcon, SquareIcon } from "lucide-react"

import { api, control, WEEKDAYS, type Queue, type RunMode, type TonightView, type Weekday } from "@/api"
import { Frame, NoticeAlert, Well, clock, errorText, type Notice } from "@/components/frame"
import { OutcomeMark, duration, jobLabel, outcomeOf } from "@/components/line-map"
import { DistributionBar } from "@/components/ui/distribution-bar"
import { Stepper, StepperIndicator, StepperItem, StepperNav, StepperSeparator, StepperTitle } from "@/components/reui/stepper"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { SetupChecklist } from "@/pages/setup"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { usePoll } from "@/lib/use-poll"
import { cn } from "@/lib/utils"

export const PHASE_WORDS: Record<string, string> = {
  "warm-up": "Warming up",
  discovery: "Reading the job boards",
  selection: "Choosing the jobs",
  tailoring: "Tailoring CVs and letters",
  applying: "Applying",
  reporting: "Writing the report",
}

export function TonightPage() {
  const tonight = usePoll(control.tonight)
  const queue = usePoll<Queue>(api.queue)
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice>(null)

  const act = async (key: string, fn: () => Promise<Notice>) => {
    setBusy(key)
    try {
      setNotice(await fn())
    } catch (e) {
      setNotice({ tone: "error", title: "That did not work", text: errorText(e) })
    } finally {
      setBusy(null)
      await Promise.all([tonight.refresh(), queue.refresh()])
    }
  }

  const t = tonight.data
  if (!t) {
    return tonight.error ? <NoticeAlert notice={{ tone: "error", title: "The dashboard server cannot be reached", text: `${tonight.error} It tries again every few seconds.` }} /> : <Loading />
  }
  const run = t.run
  const running = run?.status === "running"

  const start = (mode: RunMode) =>
    act(`start:${mode}`, async () => {
      await control.start(mode)
      return { tone: "info", title: mode === "live" ? "Live run started" : "Dry run started", text: "Hermes is warming up; the line fills in as the run moves." }
    })
  const stop = () =>
    act("stop", async () => {
      const { run } = await api.stop()
      return { tone: "info", title: "Run stopped", text: `Stopped while ${(PHASE_WORDS[run.phase] ?? run.phase).toLowerCase()}. Resume it here when you are ready.` }
    })
  const resume = () =>
    act("resume", async () => {
      await api.applyNow()
      return { tone: "info", title: "Resuming the run", text: "Hermes carries on from the phase it stopped in." }
    })

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold text-balance">{headline(t)}</h1>
          {run ? (
            <p className="font-mono text-xs text-muted-foreground">
              Run {run.number} · {run.dryRun ? "dry" : "live"}
              {run.applyOnly ? ", apply only" : ""} · started {clock(run.startedAt)}
              {run.agents[0] ? ` · ${run.agents[0].label}, last call ${clock(run.agents[0].lastSeen)}` : ""}
            </p>
          ) : null}
          {t.canStart.ok ? (
            <p className="text-xs text-muted-foreground">
              Starts in {t.agent.label}.{" "}
              <a href="#settings/agent" className="underline hover:text-foreground">
                Change the agent
              </a>
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {t.canStart.ok ? (
            <>
              <Button variant="outline" disabled={busy !== null} onClick={() => void start("dry")}>
                {busy === "start:dry" ? <Spinner data-icon="inline-start" /> : <PlayIcon data-icon="inline-start" />}
                Start a dry run
              </Button>
              <StartLive busy={busy} onStart={() => void start("live")} />
            </>
          ) : null}
          {run?.status === "stopped" && t.applyNow.action === "resume" ? (
            <Button disabled={busy !== null} onClick={() => void resume()}>
              {busy === "resume" ? <Spinner data-icon="inline-start" /> : <RotateCwIcon data-icon="inline-start" />}
              Resume run {run.number}
            </Button>
          ) : null}
          {running ? <StopNight busy={busy} onStop={() => void stop()} /> : null}
        </div>
      </header>

      <NoticeAlert notice={notice} />
      {t.preparing ? <p className="text-sm text-muted-foreground">Fetching the newest postings before the run starts. This can take up to half an hour; the run begins when it is done.</p> : null}
      <SetupChecklist boards={t.boards} />
      {queue.data?.items.length ? (
        <Alert className="border-warning/50">
          <InboxIcon />
          <AlertTitle>{queue.data.items.length === 1 ? "1 job needs you" : `${queue.data.items.length} jobs need you`}</AlertTitle>
          <AlertDescription>
            The agent stopped on a page it could not finish.{" "}
            <a href="#needs-you" className="underline hover:text-foreground">
              Open Needs you
            </a>
          </AlertDescription>
        </Alert>
      ) : null}
      {!t.canStart.ok && !running && run?.status !== "stopped" && t.canStart.reason ? <p className="text-sm text-muted-foreground">{t.canStart.reason}</p> : null}

      {run ? (
        <RunPanel t={t} run={run} />
      ) : (
        <Frame title="This run">
          <Well className="px-3 py-5 sm:px-6">
            <FirstNight />
          </Well>
        </Frame>
      )}

      <div className="grid gap-5 lg:grid-cols-2">
        <NextNight t={t} onSaved={(text) => setNotice({ tone: "info", title: "Schedule saved", text })} onError={(text) => setNotice({ tone: "error", title: "The schedule did not change", text })} refresh={tonight.refresh} />
        {t.canStart.ok || running || run?.status === "stopped" ? <KeepGoing busy={busy !== null} onChange={() => void Promise.all([tonight.refresh(), queue.refresh()])} /> : null}
      </div>
    </div>
  )
}

function headline(t: TonightView): string {
  const run = t.run
  if (!run) return "Start your first run"
  if (run.status === "finished") return `Run ${run.number} is done`
  if (run.status === "stopped") return `Run ${run.number} is stopped${run.stopReason ? `: ${run.stopReason}` : ""}`
  const phase = PHASE_WORDS[run.phase] ?? run.phase
  if (run.phase === "applying") {
    const done = t.slots.filter((s) => ["submitted", "failed", "needs-you"].includes(s.state)).length
    return `${phase}, job ${Math.min(done + 1, t.slots.length)} of ${t.slots.length}`
  }
  return phase
}

/** Keep going: run after run, with pauses, until the user stops it. For a Mac that stays on at home. */
function KeepGoing({ busy, onChange }: { busy: boolean; onChange: () => void }) {
  const loop = usePoll(() => control.loop(), 10_000)
  const [min, setMin] = useState("")
  const [max, setMax] = useState("")
  const [error, setError] = useState<string | null>(null)
  const l = loop.data
  if (!l) return null
  const change = async (c: { enabled?: boolean; pauseMinMinutes?: number; pauseMaxMinutes?: number }) => {
    setError(null)
    try {
      await control.setLoop(c)
      await loop.refresh()
      onChange()
    } catch (e) {
      setError(errorText(e))
    }
  }
  return (
    <Frame title="Keep going" aside={l.enabled ? <Badge>on</Badge> : <span className="font-mono text-xs">off</span>}>
      <Well className="flex flex-col gap-3">
        {l.enabled ? (
          <>
            <p className="text-sm">{l.note ?? "Running."}</p>
            <p className="text-xs text-muted-foreground">
              {l.nextAt ? `Next run at ${clock(l.nextAt)}. ` : ""}
              {l.runsStarted} run{l.runsStarted === 1 ? "" : "s"} started. Pauses between runs are {l.pauseMinMinutes} to {l.pauseMaxMinutes} minutes, longer after a run that applied to nothing. Stopping the run stops this too.
            </p>
            <div>
              <Button variant="outline" disabled={busy} onClick={() => void change({ enabled: false })}>
                <SquareIcon data-icon="inline-start" />
                Stop looping
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              Run live again and again while this computer stays on, with a pause between runs, until you stop it. The boards' limits, the random gaps between actions and the rotation across boards still hold.
            </p>
            <FieldGroup className="sm:flex-row">
              <Field>
                <FieldLabel htmlFor="loop-min">Shortest pause (minutes)</FieldLabel>
                <Input id="loop-min" inputMode="numeric" placeholder={String(l.pauseMinMinutes)} value={min} onChange={(e) => setMin(e.target.value)} />
              </Field>
              <Field>
                <FieldLabel htmlFor="loop-max">Longest pause (minutes)</FieldLabel>
                <Input id="loop-max" inputMode="numeric" placeholder={String(l.pauseMaxMinutes)} value={max} onChange={(e) => setMax(e.target.value)} />
              </Field>
            </FieldGroup>
            <div>
              <Button
                disabled={busy}
                onClick={() => void change({ enabled: true, ...(min ? { pauseMinMinutes: Number(min) } : {}), ...(max ? { pauseMaxMinutes: Number(max) } : {}) })}
              >
                <PlayIcon data-icon="inline-start" />
                Keep going until I stop
              </Button>
            </div>
          </>
        )}
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
      </Well>
    </Frame>
  )
}

function StartLive({ busy, onStart }: { busy: string | null; onStart: () => void }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger render={<Button disabled={busy !== null} />}>
        {busy === "start:live" ? <Spinner data-icon="inline-start" /> : <MoonStarIcon data-icon="inline-start" />}
        Start a live run
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Start a live run?</AlertDialogTitle>
          <AlertDialogDescription>
            The agent submits real applications, up to the limit of one run, from your approved facts. Anything it is unsure about comes to Needs you instead.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Not yet</AlertDialogCancel>
          <AlertDialogAction onClick={onStart}>Start live</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** The one Stop control, on Run and on Needs you: isolated, outlined, behind a confirm. */
export function StopNight({ busy, onStop }: { busy: string | null; onStop: () => void }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger render={<Button variant="outline" className="border-destructive/50 text-destructive sm:ml-6 hover:bg-destructive/10" disabled={busy !== null} />}>
        {busy === "stop" ? <Spinner data-icon="inline-start" /> : <SquareIcon data-icon="inline-start" />}
        Stop the run
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Stop the run now?</AlertDialogTitle>
          <AlertDialogDescription>
            The agent stops before its next step. Nothing is lost: jobs not finished carry over, and you can resume the run here.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep running</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onStop}>
            Stop the run
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

const PHASES = ["warm-up", "discovery", "selection", "tailoring", "applying", "reporting"] as const

/** What a job's state counts as in the bar: its ink and word, in the order a job moves through them. */
const GROUPS: { label: string; states: string[]; ink: string }[] = [
  { label: "Submitted", states: ["submitted"], ink: "var(--success)" },
  { label: "Applying now", states: ["applying"], ink: "var(--info)" },
  { label: "Needs you", states: ["needs-you"], ink: "var(--warning)" },
  { label: "Failed", states: ["failed"], ink: "var(--destructive)" },
  { label: "Held for approval", states: ["queued"], ink: "var(--chart-5)" },
  { label: "Waiting", states: ["discovered", "selected", "drafting", "drafted", "released"], ink: "var(--border)" },
]

/** The run at a glance: its phases as a stepper with the time each took, the jobs split by outcome, and each job as a row. */
function RunPanel({ t, run }: { t: TonightView; run: NonNullable<TonightView["run"]> }) {
  const current = run.status === "finished" ? PHASES.length + 1 : Math.max(PHASES.indexOf(run.phase as (typeof PHASES)[number]), 0) + 1
  const seconds = (phase: string) => run.stages.find((s) => s.phase === phase)?.seconds
  const counts = GROUPS.map((g) => ({ ...g, value: t.slots.filter((s) => g.states.includes(s.state)).length }))
  return (
    <Frame title="This run" aside={<span className="font-mono text-xs">{duration(run.minutes * 60)} · {t.slots.length} of {t.capacity} jobs</span>}>
      <Well className="flex flex-col gap-6">
        <Stepper value={current} aria-label="The run's phases">
          <StepperNav className="hidden md:flex">
            {PHASES.map((phase, i) => (
              <StepperItem key={phase} step={i + 1} className="gap-2">
                <div className="flex items-center gap-2">
                  <StepperIndicator className="size-3 rounded-full border border-border bg-transparent data-[state=active]:border-line data-[state=active]:bg-line data-[state=completed]:border-foreground data-[state=completed]:bg-foreground" />
                  <div className="flex flex-col">
                    <StepperTitle className="text-sm font-medium whitespace-nowrap">{PHASE_SHORT[phase]}</StepperTitle>
                    <span className="font-mono text-xs text-muted-foreground">{seconds(phase) !== undefined ? duration(seconds(phase)!) : "not yet"}</span>
                  </div>
                </div>
                {i < PHASES.length - 1 ? <StepperSeparator className="mx-3 data-[state=completed]:bg-primary" /> : null}
              </StepperItem>
            ))}
          </StepperNav>
        </Stepper>
        <ol className="flex flex-col gap-1.5 text-sm md:hidden">
          {PHASES.map((phase, i) => (
            <li key={phase} className="flex items-center gap-3">
              <span aria-hidden className={cn("size-2.5 rounded-full", i + 1 === current ? "bg-line" : i + 1 < current ? "bg-foreground" : "border border-muted-foreground")} />
              <span className="flex-1">{PHASE_SHORT[phase]}</span>
              <span className="font-mono text-xs text-muted-foreground">{seconds(phase) !== undefined ? duration(seconds(phase)!) : ""}</span>
            </li>
          ))}
        </ol>
        {t.slots.length > 0 ? (
          <>
            <DistributionBar showValues segments={counts.map((c) => ({ name: c.label, value: c.value, color: c.ink }))} />
            <div className="overflow-hidden rounded-lg border">
              <Table>
                <TableBody>
                  {t.slots.map((s) => {
                    const o = outcomeOf(s.state)
                    return (
                      <TableRow key={s.id} className="h-10">
                        <TableCell className="w-10 min-w-10 pl-3">
                          <OutcomeMark outcome={o} />
                        </TableCell>
                        <TableCell className="w-full max-w-0 truncate pr-3">
                          {s.state === "needs-you" ? (
                            <a href={`#job=${encodeURIComponent(s.id)}`} className="underline-offset-4 hover:underline">
                              {jobLabel(s)}
                            </a>
                          ) : (
                            jobLabel(s)
                          )}
                        </TableCell>
                        <TableCell className="hidden pr-6 whitespace-nowrap text-muted-foreground sm:table-cell">{o.label}</TableCell>
                        <TableCell className="pr-3 text-right font-mono text-xs whitespace-nowrap text-muted-foreground">{clock(s.updatedAt)}</TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </div>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">No job is chosen yet. Jobs show here as discovery picks them.</p>
        )}
      </Well>
    </Frame>
  )
}

const PHASE_SHORT: Record<string, string> = { "warm-up": "Warm up", discovery: "Discover", selection: "Select", tailoring: "Tailor", applying: "Apply", reporting: "Report" }

function FirstNight() {
  return (
    <div className="flex max-w-prose flex-col gap-3 py-4">
      <h2 className="text-lg font-semibold">No run yet</h2>
      <p className="text-sm text-muted-foreground">
        Start with a dry run: the agent reads the job boards, picks the jobs, tailors a CV and letter for each and fills every form, then stops before Submit. Check the documents and answers in the morning, then start a live night or set a daily time.
      </p>
      <p className="text-sm text-muted-foreground">
        Keep this Mac awake and plugged in while a run goes. Sign in to LinkedIn and the job boards once in the Chrome window the services open.
      </p>
    </div>
  )
}

const DAY_LABELS: Record<Weekday, string> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" }

/** "every day", "weekdays", "weekends" or the days, as a short phrase. */
function daysPhrase(days: readonly Weekday[]): string {
  if (days.length === WEEKDAYS.length) return "every day"
  if (days.length === 5 && !days.includes("sat") && !days.includes("sun")) return "weekdays"
  if (days.length === 2 && days.includes("sat") && days.includes("sun")) return "weekends"
  return days.map((d) => DAY_LABELS[d]).join(", ")
}

function NextNight({ t, onSaved, onError, refresh }: { t: TonightView; onSaved: (text: string) => void; onError: (text: string) => void; refresh: () => Promise<void> }) {
  const [time, setTime] = useState(t.schedule?.time ?? "22:30")
  const [mode, setMode] = useState<RunMode>(t.schedule?.mode ?? "dry")
  const [days, setDays] = useState<Weekday[]>(t.schedule?.days ?? [...WEEKDAYS])
  const [saving, setSaving] = useState(false)
  const save = async (off: boolean) => {
    setSaving(true)
    try {
      const res = await control.setSchedule(off ? null : { time, mode, days })
      onSaved(res.message || (off ? "No scheduled run." : `A ${mode} run ${daysPhrase(days)} at ${time}.`))
    } catch (e) {
      onError(errorText(e))
    } finally {
      setSaving(false)
      await refresh()
    }
  }
  return (
    <Frame title="Next run" aside={<span className="font-mono text-xs">{t.schedule ? daysPhrase(t.schedule.days) : "by hand"}</span>}>
      <Well className="flex flex-col gap-4">
        {t.schedule ? (
          <p className="flex items-baseline gap-3">
            <span className="font-mono text-4xl font-medium tracking-tight">{t.schedule.time}</span>
            <span className="text-sm text-muted-foreground">{t.schedule.mode} · next {clock(t.nextAt)}</span>
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">You start each run yourself. Set a time and the days, and the Mac starts one by itself, at any hour.</p>
        )}
        <FieldGroup className="gap-3">
          <div className="flex flex-wrap items-end gap-3">
            <Field className="w-auto">
              <FieldLabel htmlFor="schedule-time">Time</FieldLabel>
              <TimePicker id="schedule-time" label="Time" value={time} onChange={setTime} />
            </Field>
            <ToggleGroup value={[mode]} onValueChange={(v: string[]) => v[0] && setMode(v[0] as RunMode)} variant="outline" aria-label="Kind of run">
              <ToggleGroupItem value="dry">Dry</ToggleGroupItem>
              <ToggleGroupItem value="live">Live</ToggleGroupItem>
            </ToggleGroup>
          </div>
          <Field>
            <FieldLabel id="schedule-days">Days</FieldLabel>
            <ToggleGroup multiple className="flex-wrap" value={days} onValueChange={(v: string[]) => setDays(WEEKDAYS.filter((d) => v.includes(d)))} variant="outline" aria-labelledby="schedule-days">
              {WEEKDAYS.map((d) => (
                <ToggleGroupItem key={d} value={d}>
                  {DAY_LABELS[d]}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </Field>
          <FieldDescription>The Mac must be awake then; a run missed while it slept starts when it wakes. The services start by themselves when they are down.</FieldDescription>
          <div className="flex gap-2">
            <Button size="sm" disabled={saving || days.length === 0 || !/^\d\d:\d\d$/.test(time)} onClick={() => void save(false)}>
              {saving ? <Spinner data-icon="inline-start" /> : null}
              {t.schedule ? "Save" : "Schedule runs"}
            </Button>
            {t.schedule ? (
              <Button size="sm" variant="ghost" disabled={saving} onClick={() => void save(true)}>
                Turn off
              </Button>
            ) : null}
          </div>
        </FieldGroup>
      </Well>
    </Frame>
  )
}

function Loading() {
  return (
    <div className="flex flex-col gap-5" aria-busy>
      <Skeleton className="h-12 w-80" />
      <Skeleton className="h-72 w-full" />
      <div className="grid gap-5 lg:grid-cols-3">
        <Skeleton className="h-48" />
        <Skeleton className="h-48" />
        <Skeleton className="h-48" />
      </div>
    </div>
  )
}
