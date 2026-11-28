// Tonight: where the night's run is, as a line map, what it has done, what needs the user, and
// when the next night leaves. Start a dry or live night, stop it, resume it, or set the
// daily schedule, all without a terminal.

import { useState } from "react"
import { ArrowRightIcon, MoonStarIcon, PlayIcon, RotateCwIcon, SquareIcon } from "lucide-react"

import { api, control, type Queue, type RunMode, type TonightView } from "@/api"
import { Frame, NoticeAlert, Well, clock, errorText, type Notice } from "@/components/frame"
import { LineMap, OUTCOME, OutcomeMark, duration, jobLabel, outcomeOf, stationStages } from "@/components/line-map"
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
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { usePoll } from "@/lib/use-poll"

export const PHASE_WORDS: Record<string, string> = {
  "warm-up": "Warming up",
  discovery: "Reading the job boards",
  selection: "Choosing tonight's jobs",
  tailoring: "Tailoring CVs and letters",
  applying: "Applying",
  reporting: "Writing the report",
}

/** The job boards whose session the login preflight did not find signed in: the night leaves them alone. */
function BoardSessions({ boards }: { boards: TonightView["boards"] }) {
  const due = boards.filter((b) => b.status !== "logged-in" || b.stale)
  if (due.length === 0) return null
  const words = (b: TonightView["boards"][number]) =>
    b.status === null ? "not checked" : b.status === "logged-in" ? "checked long ago" : b.status === "checkpoint" ? "security check" : "signed out"
  return (
    <p className="text-sm text-muted-foreground" role="status">
      Job boards to sign in to before tonight: {due.map((b) => `${b.site} (${words(b)})`).join(", ")}. Close the agent's Chrome (<span className="font-mono">job-autopilot stop</span>), then run <span className="font-mono">job-autopilot login</span>.
    </p>
  )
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
  const n = (state: string) => t.slots.filter((s) => s.state === state).length

  const start = (mode: RunMode) =>
    act(`start:${mode}`, async () => {
      await control.start(mode)
      return { tone: "info", title: mode === "live" ? "Live night started" : "Dry night started", text: "Hermes is warming up; the line fills in as the run moves." }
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
              Night {run.number} · {run.dryRun ? "dry" : "live"}
              {run.applyOnly ? ", apply only" : ""} · started {clock(run.startedAt)}
              {run.agents[0] ? ` · ${run.agents[0].label}, last call ${clock(run.agents[0].lastSeen)}` : ""}
            </p>
          ) : null}
          {t.canStart.ok ? (
            <p className="text-xs text-muted-foreground">
              Starts in {t.agent.label}.{" "}
              <a href="#connections" className="underline hover:text-foreground">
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
                Start a dry night
              </Button>
              <StartLive busy={busy} onStart={() => void start("live")} />
            </>
          ) : null}
          {run?.status === "stopped" && t.applyNow.action === "resume" ? (
            <Button disabled={busy !== null} onClick={() => void resume()}>
              {busy === "resume" ? <Spinner data-icon="inline-start" /> : <RotateCwIcon data-icon="inline-start" />}
              Resume night {run.number}
            </Button>
          ) : null}
          {running ? <StopNight busy={busy} onStop={() => void stop()} /> : null}
        </div>
      </header>

      <NoticeAlert notice={notice} />
      {t.preparing ? <p className="text-sm text-muted-foreground">Fetching the newest postings before the run starts. This can take up to half an hour; the run begins when it is done.</p> : null}
      <BoardSessions boards={t.boards} />
      {t.canStart.ok || running || run?.status === "stopped" ? <KeepGoing busy={busy !== null} onChange={() => void Promise.all([tonight.refresh(), queue.refresh()])} /> : null}
      {!t.canStart.ok && !running && run?.status !== "stopped" && t.canStart.reason ? <p className="text-sm text-muted-foreground">{t.canStart.reason}</p> : null}

      <Frame title="Tonight's line" aside={run ? <span className="font-mono text-xs">{run.minutes} min · {t.slots.length} of {t.capacity} jobs</span> : null}>
        <Well className="px-3 py-5 sm:px-6">
          {run ? (
            <>
              <LineMap run={run} slots={t.slots} capacity={t.capacity} className="hidden md:block" />
              <StageList t={t} />
              <Legend />
            </>
          ) : (
            <FirstNight />
          )}
        </Well>
      </Frame>

      <div className="grid gap-5 lg:grid-cols-3">
        <Frame title="Submitted" aside={n("failed") ? <span className="font-mono text-xs text-destructive">{n("failed")} failed</span> : <span className="font-mono text-xs">with proof</span>}>
          <Well className="flex flex-col gap-3">
            <p className="font-mono text-4xl font-medium tracking-tight">{n("submitted")}</p>
            <ul className="flex flex-col gap-1.5 text-sm">
              {t.slots
                .filter((s) => s.state === "submitted")
                .slice(-4)
                .map((s) => (
                  <li key={s.id} className="flex items-baseline justify-between gap-3">
                    <span className="truncate">{s.company ?? s.id}</span>
                    <span className="shrink-0 font-mono text-xs text-muted-foreground">{clock(s.updatedAt)}</span>
                  </li>
                ))}
              {n("submitted") > 4 ? <li className="text-xs text-muted-foreground">and {n("submitted") - 4} earlier</li> : null}
            </ul>
            {n("failed") ? (
              <ul aria-label="Failed tonight" className="flex flex-col gap-1.5 border-t pt-3 text-sm">
                {t.slots
                  .filter((s) => s.state === "failed")
                  .map((s) => (
                    <li key={s.id} className="flex items-center gap-2.5">
                      <OutcomeMark outcome={OUTCOME["failed"]!} />
                      <span className="min-w-0 flex-1 truncate">{jobLabel(s)}</span>
                      <span className="shrink-0 font-mono text-xs text-muted-foreground">{clock(s.updatedAt)}</span>
                    </li>
                  ))}
                <li className="text-xs text-muted-foreground">Details are in the night's report in History.</li>
              </ul>
            ) : null}
            {n("submitted") ? (
              <a href="#history" className="text-sm text-muted-foreground underline hover:text-foreground">
                Proof for each in History
              </a>
            ) : (
              <p className="text-sm text-muted-foreground">Each submission shows here with the time it went out.</p>
            )}
          </Well>
        </Frame>

        <Frame title="Needs you" aside={queue.data?.items.length ? <Badge className="bg-warning text-warning-foreground">{queue.data.items.length}</Badge> : null}>
          <Well className="flex flex-col gap-2">
            {queue.data?.items.length ? (
              queue.data.items.slice(0, 3).map((item) => (
                <a key={item.id} href={`#job=${encodeURIComponent(item.id)}`} className="group flex items-center gap-3 rounded-md p-2 -m-2 hover:bg-accent">
                  <OutcomeMark outcome={OUTCOME["needs-you"]!} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{[item.company, item.title].filter(Boolean).join(" · ") || item.id}</span>
                    <span className="block truncate text-xs text-muted-foreground">{item.flag?.detail ?? item.reason ?? "Stopped on a page it could not finish."}</span>
                  </span>
                  <ArrowRightIcon className="text-muted-foreground transition-transform group-hover:translate-x-0.5" />
                </a>
              ))
            ) : (
              <p className="text-sm text-muted-foreground">Nothing. When a job needs you (a CAPTCHA, a login, a question the answers do not cover), it shows here and on your Mac as a notification.</p>
            )}
          </Well>
        </Frame>

        <NextNight t={t} onSaved={(text) => setNotice({ tone: "info", title: "Schedule saved", text })} onError={(text) => setNotice({ tone: "error", title: "The schedule did not change", text })} refresh={tonight.refresh} />
      </div>
    </div>
  )
}

function headline(t: TonightView): string {
  const run = t.run
  if (!run) return "Start your first night"
  if (run.status === "finished") return `Night ${run.number} is done`
  if (run.status === "stopped") return `Night ${run.number} is stopped${run.stopReason ? `: ${run.stopReason}` : ""}`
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
              Run live again and again while this computer stays on, with a pause between runs, until you stop it. The boards' limits, the random gaps between actions and the rotation across boards still hold. With the run window on, it waits for the window; turn the window off in Settings to run in the day.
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
        Start a live night
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Start a live night?</AlertDialogTitle>
          <AlertDialogDescription>
            The agent submits real applications, up to tonight's limit, from your approved facts. Anything it is unsure about comes to Needs you instead.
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

/** The one Stop control, on Tonight and on Needs you: isolated, outlined, behind a confirm. */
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

/** The map's content on a phone: the stations as a list, each with its time, then one dot per job. */
function StageList({ t }: { t: TonightView }) {
  const run = t.run
  if (!run) return null
  return (
    <div className="flex flex-col gap-4 md:hidden">
      <StageRows run={run} />
      {t.slots.length > 0 ? (
        <ul aria-label="Tonight's jobs" className="flex flex-wrap gap-1">
          {t.slots.map((s) => {
            const o = outcomeOf(s.state)
            const name = `${jobLabel(s)}: ${o.label}`
            return (
              <li key={s.id}>
                {s.state === "needs-you" ? (
                  <a href={`#job=${encodeURIComponent(s.id)}`} aria-label={name} className="flex size-6 items-center justify-center rounded-md hover:bg-accent">
                    <OutcomeMark outcome={o} />
                  </a>
                ) : (
                  <span title={name} className="flex size-6 items-center justify-center">
                    <OutcomeMark outcome={o} />
                    <span className="sr-only">{name}</span>
                  </span>
                )}
              </li>
            )
          })}
        </ul>
      ) : null}
    </div>
  )
}

function StageRows({ run }: { run: NonNullable<TonightView["run"]> }) {
  return (
    <ol className="flex flex-col gap-2">
      {stationStages(run).map((s) => (
          <li key={s.phase} className="flex items-center gap-3 text-sm">
            <span aria-hidden className={s.phase === run.phase && run.status === "running" ? "size-3 rounded-full bg-line" : "size-3 rounded-full border-2 border-foreground"} />
            <span className="flex-1">{PHASE_WORDS[s.phase] ?? s.phase}</span>
            <span className="font-mono text-xs text-muted-foreground">{duration(s.seconds)}</span>
          </li>
        ))}
    </ol>
  )
}

function Legend() {
  const items = [OUTCOME["submitted"], OUTCOME["needs-you"], OUTCOME["applying"], OUTCOME["failed"], outcomeOf("released")]
  return (
    <ul className="mt-4 flex flex-wrap gap-x-5 gap-y-2 text-xs text-muted-foreground">
      {items.map((o) =>
        o ? (
          <li key={o.label} className="flex items-center gap-1.5">
            <OutcomeMark outcome={o} className="size-3" />
            {o.label}
          </li>
        ) : null,
      )}
    </ul>
  )
}

function FirstNight() {
  return (
    <div className="flex max-w-prose flex-col gap-3 py-4">
      <h2 className="text-lg font-semibold">No night has run yet</h2>
      <p className="text-sm text-muted-foreground">
        Start with a dry night: the agent reads the job boards, picks tonight's jobs, tailors a CV and letter for each and fills every form, then stops before Submit. Check the documents and answers in the morning, then start a live night or set a daily time.
      </p>
      <p className="text-sm text-muted-foreground">
        Keep this Mac awake and plugged in while a night runs. Sign in to LinkedIn and the job boards once in the Chrome window the services open.
      </p>
    </div>
  )
}

function NextNight({ t, onSaved, onError, refresh }: { t: TonightView; onSaved: (text: string) => void; onError: (text: string) => void; refresh: () => Promise<void> }) {
  const [time, setTime] = useState(t.schedule?.time ?? "22:30")
  const [mode, setMode] = useState<RunMode>(t.schedule?.mode ?? "dry")
  const [saving, setSaving] = useState(false)
  const save = async (off: boolean) => {
    setSaving(true)
    try {
      const res = await control.setSchedule(off ? null : { time, mode })
      onSaved(res.message || (off ? "No daily run." : `A ${mode} night every day at ${time}.`))
    } catch (e) {
      onError(errorText(e))
    } finally {
      setSaving(false)
      await refresh()
    }
  }
  return (
    <Frame title="Next night" aside={<span className="font-mono text-xs">{t.schedule ? "daily" : "by hand"}</span>}>
      <Well className="flex flex-col gap-4">
        {t.schedule ? (
          <p className="flex items-baseline gap-3">
            <span className="font-mono text-4xl font-medium tracking-tight">{t.schedule.time}</span>
            <span className="text-sm text-muted-foreground">{t.schedule.mode} · next {clock(t.nextAt)}</span>
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">You start each night yourself. Set a time and the Mac starts one every day.</p>
        )}
        <FieldGroup className="gap-3">
          <div className="flex flex-wrap items-end gap-3">
            <Field className="w-28">
              <FieldLabel htmlFor="schedule-time">Time</FieldLabel>
              <Input id="schedule-time" type="time" value={time} onChange={(e) => setTime(e.target.value)} />
            </Field>
            <ToggleGroup value={[mode]} onValueChange={(v: string[]) => v[0] && setMode(v[0] as RunMode)} variant="outline" aria-label="Kind of night">
              <ToggleGroupItem value="dry">Dry</ToggleGroupItem>
              <ToggleGroupItem value="live">Live</ToggleGroupItem>
            </ToggleGroup>
          </div>
          <FieldDescription>The Mac must be awake then; a night missed while it slept starts when it wakes.</FieldDescription>
          <div className="flex gap-2">
            <Button size="sm" disabled={saving || !/^\d\d:\d\d$/.test(time)} onClick={() => void save(false)}>
              {saving ? <Spinner data-icon="inline-start" /> : null}
              {t.schedule ? "Save" : "Run every day"}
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
