import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react"
import { flushSync } from "react-dom"
import {
  BookOpenTextIcon,
  MessagesSquareIcon,
  CircleCheckIcon,
  ExternalLinkIcon,
  HandIcon,
  HistoryIcon,
  InboxIcon,
  KanbanSquareIcon,
  MoonStarIcon,
  SlidersHorizontalIcon,
  MonitorIcon,
  OctagonXIcon,
  PlayIcon,
  Trash2Icon,
  type LucideIcon,
} from "lucide-react"

import { api, type LiveStatus, type Queue, type QueueItem } from "@/api"
import { HistoryNightsPage } from "@/pages/history"
import { LibraryPage } from "@/pages/library"
import { PipelinePage } from "@/pages/pipeline"
import { SettingsPage } from "@/pages/settings"
import { PHASE_WORDS, StopNight, TonightPage } from "@/pages/tonight"
import { NoticeAlert, Well } from "@/components/frame"
import { OutcomeMark, outcomeOf } from "@/components/line-map"
import { cn } from "@/lib/utils"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"

const POLL_MS = 5000

// The chat brings the AI SDK and a Markdown renderer: loaded only when its page opens.
const ChatPage = lazy(() => import("@/pages/chat").then((m) => ({ default: m.ChatPage })))

// The dashboard's pages. The address's hash names the page, so a link or reload keeps it;
// the review UI's older page names still lead to the page that now holds them.
const VIEWS: { id: string; label: string; icon: LucideIcon }[] = [
  { id: "tonight", label: "Tonight", icon: MoonStarIcon },
  { id: "needs-you", label: "Needs you", icon: InboxIcon },
  { id: "pipeline", label: "Pipeline", icon: KanbanSquareIcon },
  { id: "library", label: "Library and answers", icon: BookOpenTextIcon },
  { id: "history", label: "History", icon: HistoryIcon },
  { id: "chat", label: "Chat", icon: MessagesSquareIcon },
  { id: "settings", label: "Settings", icon: SlidersHorizontalIcon },
]
const OLD_VIEWS: Record<string, string> = {
  summary: "history",
  documents: "history",
  provisional: "library",
  queued: "library",
  answers: "library",
  vault: "settings",
  replies: "history",
  connections: "settings",
}

const viewFromHash = (): string => {
  const id = window.location.hash.replace(/^#\/?/, "")
  if (id.startsWith("job=")) return "needs-you"
  if (OLD_VIEWS[id]) return OLD_VIEWS[id]
  return VIEWS.some((v) => v.id === id) ? id : "tonight"
}

const tabFromHash = (): string => window.location.hash.replace(/^#\/?/, "")

/** Changes the page with a cross-fade where the browser has View Transitions and motion is welcome. */
function changePage(update: () => void) {
  const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown }
  if (doc.startViewTransition && window.matchMedia("(prefers-reduced-motion: no-preference)").matches) doc.startViewTransition(() => flushSync(update))
  else update()
}

// A notification's click opens #job=<id> (#102): that job's card, in the needs-you view.
const jobFromHash = (): string | null => {
  const m = /^#job=(.+)$/.exec(window.location.hash)
  return m?.[1] ? decodeURIComponent(m[1]) : null
}

const KIND_LABELS: Record<string, string> = {
  captcha: "CAPTCHA",
  login: "Login",
  "unknown-question": "Unknown question",
  "unknown-page": "Unknown page",
  "step-cap": "Too many steps",
  error: "Error",
}

type Notice = { tone: "info" | "error"; title: string; text: string } | null

export function App() {
  const [queue, setQueue] = useState<Queue | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [view, setView] = useState(viewFromHash)
  // An old link (#answers, #vault, #documents, ...) opens its page on that tab.
  const [tab, setTab] = useState(tabFromHash)
  const [focus, setFocus] = useState(jobFromHash)
  const [status, setStatus] = useState<LiveStatus | null>(null)
  const applyingBefore = useRef<Set<string>>(new Set())

  useEffect(() => {
    const onHash = () =>
      changePage(() => {
        setView(viewFromHash())
        setTab(tabFromHash())
        setFocus(jobFromHash())
      })
    window.addEventListener("hashchange", onHash)
    return () => window.removeEventListener("hashchange", onHash)
  }, [])

  const refresh = useCallback(async () => {
    try {
      const [q, st] = await Promise.all([api.queue(), api.status()])
      setQueue(q)
      setStatus(st)
      // A job the user handed back that the agent has just picked up again.
      const back = st.applying.find((a) => a.handedBack && !applyingBefore.current.has(a.id))
      if (back) setNotice({ tone: "info", title: "The agent took your job back", text: `It is finishing ${[back.company, back.title].filter(Boolean).join(", ") || back.id} now.` })
      applyingBefore.current = new Set(st.applying.map((a) => a.id))
      setLoadError(null)
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
    }
  }, [])

  // Scroll a notification's job into view once its card is there.
  useEffect(() => {
    if (!focus || !queue) return
    document.getElementById(`job-${focus}`)?.scrollIntoView({ block: "center", behavior: "smooth" })
  }, [focus, queue])

  // Only while the page is in view: a tab left open in the background must not keep the
  // on-demand stack up, or start it again after it went idle (#105).
  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh()
    }, POLL_MS)
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh()
    }
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [refresh])

  const act = async (key: string, fn: () => Promise<Notice>) => {
    setBusy(key)
    try {
      setNotice(await fn())
    } catch (error) {
      setNotice({ tone: "error", title: "That did not work", text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(null)
      await refresh()
    }
  }

  const resolve = (item: QueueItem) =>
    act(`resolve:${item.id}`, async () => {
      const res = await api.resolve(item.id)
      if (res.outcome !== "refill" && res.novncUrl) window.open(res.novncUrl, "autopilot-novnc", "noopener")
      return { tone: "info", title: res.outcome === "refill" ? "Refilling the form" : "Your turn", text: res.detail }
    })

  const done = (item: QueueItem, note: string) =>
    act(`done:${item.id}`, async () => {
      const res = await api.done(item.id, note.trim() || undefined)
      return res.next === "next-run"
        ? { tone: "info", title: "Handed back", text: `The run is over, so the autopilot starts a new one for ${jobName(item)} by itself as soon as it can, and finishes it from the page you left it on.` }
        : { tone: "info", title: "Handed back", text: `The agent finishes ${jobName(item)} from the page you left it on.` }
    })

  const removeJob = (item: QueueItem) => {
    if (!window.confirm(`Remove ${jobName(item)}? The autopilot will not apply to it, tonight or later.`)) return
    return act(`remove:${item.id}`, async () => {
      await api.remove(item.id)
      return { tone: "info", title: "Removed", text: `${jobName(item)} is skipped for good; no run will apply to it.` }
    })
  }

  const applyNow = () =>
    act("apply-now", async () => {
      const res = await api.applyNow()
      if (res.action === "continue") return { tone: "info", title: "Carrying on with the run", text: "The run had no agent on it; Hermes carries on with it, handed-back jobs first." }
      return res.action === "resume"
        ? { tone: "info", title: "Resuming the run", text: "Hermes resumes the stopped run; it takes your approved and handed-back jobs as it goes." }
        : { tone: "info", title: "Applying now", text: "Hermes started an apply-only run for the jobs you approved or handed back. Follow it here." }
    })

  const stop = () =>
    act("stop", async () => {
      const { run } = await api.stop()
      return { tone: "info", title: "Run stopped", text: `Stopped while ${(PHASE_WORDS[run.phase] ?? run.phase).toLowerCase()}. Resume it here when you are ready.` }
    })

  const count = queue?.items.length ?? 0

  // On a phone the nav is one scrolling row: keep the open page's tab in view.
  const navRef = useRef<HTMLElement>(null)
  useEffect(() => {
    navRef.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }, [view])

  return (
    <div className="flex min-h-svh flex-col bg-background text-foreground md:flex-row">
      <aside className="flex shrink-0 flex-col gap-4 border-b bg-sidebar p-3 md:sticky md:top-0 md:h-svh md:w-60 md:border-r md:border-b-0 md:p-4">
        <a href="#tonight" className="flex items-center gap-2.5 px-2 py-1">
          <span aria-hidden className="size-3.5 rounded-full border-[3px] border-line" />
          <span className="text-sm font-semibold">Job Autopilot</span>
        </a>
        <nav ref={navRef} aria-label="Dashboard" className="flex gap-1 overflow-x-auto md:flex-col">
          {VIEWS.map((v) => (
            <Button
              key={v.id}
              variant="ghost"
              className={cn("shrink-0 justify-start text-muted-foreground", v.id === view && "bg-sidebar-accent text-foreground")}
              aria-current={v.id === view ? "page" : undefined}
              render={<a href={`#${v.id}`} />}
            >
              <v.icon data-icon="inline-start" />
              {v.label}
              {v.id === "needs-you" && count > 0 ? <Badge className="ml-auto bg-warning text-warning-foreground">{count}</Badge> : null}
            </Button>
          ))}
        </nav>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col gap-6 p-4 md:p-8" style={{ viewTransitionName: "main" }}>
        {view === "tonight" ? <TonightPage /> : null}
        {view === "pipeline" ? <PipelinePage /> : null}
        {view === "chat" ? (
          <Suspense fallback={<Skeleton className="h-96" />}>
            <ChatPage />
          </Suspense>
        ) : null}
        {view === "library" ? <LibraryPage key={tab} tab={tab} /> : null}
        {view === "history" ? <HistoryNightsPage key={tab} tab={tab} /> : null}
        {view === "settings" ? <SettingsPage key={tab} tab={tab} /> : null}
        {view === "needs-you" ? (
          <>
            <header className="flex flex-wrap items-start justify-between gap-4">
              <div className="flex flex-col gap-1">
                <h1 className="text-2xl font-semibold">Needs you</h1>
                <p className="max-w-2xl text-sm text-muted-foreground">{runLine(queue)}</p>
              </div>
              <div className="flex items-center gap-2">
                {queue?.novncUrl ? (
                  <Button variant="outline" render={<a href={queue.novncUrl} target="autopilot-novnc" rel="noopener" />}>
                    <MonitorIcon data-icon="inline-start" />
                    Open browser
                  </Button>
                ) : null}
                <ApplyNowButton status={status} busy={busy} onApply={() => void applyNow()} />
                {queue?.run?.status === "running" ? <StopNight busy={busy} onStop={() => void stop()} /> : null}
              </div>
            </header>
            <LiveLine status={status} />

            <NoticeAlert notice={notice} />
            {loadError ? (
              <Alert variant="destructive">
                <OctagonXIcon />
                <AlertTitle>The dashboard server cannot be reached</AlertTitle>
                <AlertDescription>{loadError} The page tries again every few seconds.</AlertDescription>
              </Alert>
            ) : null}

            {queue === null && !loadError ? <LoadingList /> : null}
            {queue && count === 0 ? (
              <Empty className="max-w-4xl flex-none border">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <InboxIcon />
                  </EmptyMedia>
                  <EmptyTitle>Nothing needs you</EmptyTitle>
                  <EmptyDescription>
                    When the agent cannot finish a job alone (a CAPTCHA, a login, a question your answers do not cover), it stops there and the job comes here with the reason and the page, and your Mac shows a notification.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : null}
            {queue && count > 0 ? (
              <ul className="flex max-w-4xl flex-col gap-4">
                {queue.items.map((item) => (
                  <li key={item.id}>
                    <JobCard
                      item={item}
                      queue={queue}
                      busy={busy}
                      focused={focus === item.id}
                      onResolve={() => void resolve(item)}
                      onDone={(note) => void done(item, note)}
                      onRemove={() => void removeJob(item)}
                    />
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        ) : null}
      </main>
    </div>
  )
}

function JobCard(props: {
  item: QueueItem
  queue: Queue
  busy: string | null
  focused: boolean
  onResolve: () => void
  onDone: (note: string) => void
  onRemove: () => void
}) {
  const { item, queue, busy } = props
  const [note, setNote] = useState("")
  const held = item.heldSince !== null
  const otherHeld = queue.held !== null && queue.held !== item.id
  const finished = queue.run?.status === "finished"
  const kind = item.flag?.kind ?? null
  const page = item.flag?.url ?? item.applyUrl

  return (
    <Card id={`job-${item.id}`} className={props.focused ? "ring-2 ring-ring" : undefined}>
      <CardHeader>
        <CardTitle className="flex items-start gap-2.5">
          <OutcomeMark outcome={outcomeOf(item.status)} className="mt-0.5" />
          {jobName(item)}
        </CardTitle>
        <CardDescription>{[item.location, flaggedAt(item)].filter(Boolean).join(", ")}</CardDescription>
        <CardAction>
          {item.status === "refilling" ? (
            <Badge variant="secondary">
              <Spinner data-icon="inline-start" />
              Refilling
            </Badge>
          ) : held ? (
            <Badge>
              <HandIcon data-icon="inline-start" />
              Your turn
            </Badge>
          ) : kind ? (
            <Badge variant="outline">{KIND_LABELS[kind] ?? kind}</Badge>
          ) : null}
        </CardAction>
      </CardHeader>
      <CardContent>
        <Well className="flex flex-col gap-4 sm:flex-row">
        {item.flag?.hasScreenshot ? (
          <a
            href={api.screenshot(item.id)}
            target="_blank"
            rel="noopener"
            className="block shrink-0 overflow-hidden rounded-md border sm:w-48"
            aria-label={`Screenshot of the page for ${jobName(item)}, full size`}
          >
            <img src={api.screenshot(item.id)} alt="" className="aspect-[4/3] w-full bg-muted object-cover object-top" />
          </a>
        ) : null}
        <div className="flex min-w-0 flex-col gap-3 text-sm">
          <p>{item.flag?.detail ?? item.reason ?? "No reason was recorded."}</p>
          {item.flag && item.flag.questions.length > 0 ? (
            <div className="flex flex-col gap-1">
              <span className="text-muted-foreground">Questions without an approved answer</span>
              <ul className="flex list-disc flex-col gap-1 pl-5">
                {item.flag.questions.map((q) => (
                  <li key={q}>{q}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {page ? (
            <a href={page} target="_blank" rel="noopener noreferrer" className="flex min-w-0 items-center gap-1 text-muted-foreground hover:text-foreground">
              <ExternalLinkIcon className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">{page}</span>
            </a>
          ) : null}
          {held ? (
            <p className="text-muted-foreground">
              The tab is in front in Chrome and the agent leaves it alone. When the page is ready for the agent again, press Continue in the tab's banner, or Done here (with a note for the agent if it needs one).
            </p>
          ) : null}
          {item.status === "needs-you" ? (
            <label className="flex flex-col gap-1.5">
              <span className="text-muted-foreground">Note for the agent (optional)</span>
              <Textarea
                value={note}
                maxLength={500}
                rows={2}
                placeholder="For example: CAPTCHA solved, go on from the Review step"
                onChange={(e) => setNote(e.target.value)}
              />
            </label>
          ) : null}
          {item.status === "refilling" ? (
            <p className="text-muted-foreground">
              The tab was closed. The agent refills the form up to this page in the run window and hands it to you.
            </p>
          ) : null}
        </div>
        </Well>
      </CardContent>
      {item.status === "needs-you" ? (
        <>
          <CardFooter className="justify-end gap-2">
            {finished ? <span className="mr-auto text-sm text-muted-foreground">The run is finished: after Done the autopilot starts a new run for this job by itself.</span> : null}
            {held ? (
              queue.novncUrl ? (
                <Button variant="outline" render={<a href={queue.novncUrl} target="autopilot-novnc" rel="noopener" />}>
                  <MonitorIcon data-icon="inline-start" />
                  Open browser
                </Button>
              ) : (
                <span className="mr-auto text-sm text-muted-foreground">The tab is in front in the Chrome window.</span>
              )
            ) : (
              <Button variant="outline" onClick={props.onResolve} disabled={busy !== null || otherHeld}>
                {busy === `resolve:${item.id}` ? <Spinner data-icon="inline-start" /> : <HandIcon data-icon="inline-start" />}
                Resolve
              </Button>
            )}
            <Button variant="ghost" className="mr-auto" onClick={props.onRemove} disabled={busy !== null}>
              {busy === `remove:${item.id}` ? <Spinner data-icon="inline-start" /> : <Trash2Icon data-icon="inline-start" />}
              Remove
            </Button>
            <Button onClick={() => props.onDone(note)} disabled={busy !== null}>
              {busy === `done:${item.id}` ? <Spinner data-icon="inline-start" /> : <CircleCheckIcon data-icon="inline-start" />}
              Done
            </Button>
          </CardFooter>
        </>
      ) : (
        <CardFooter className="justify-end gap-2">
          <Button variant="ghost" onClick={props.onRemove} disabled={busy !== null}>
            {busy === `remove:${item.id}` ? <Spinner data-icon="inline-start" /> : <Trash2Icon data-icon="inline-start" />}
            Remove
          </Button>
        </CardFooter>
      )}
    </Card>
  )
}


function ApplyNowButton(props: { status: LiveStatus | null; busy: string | null; onApply: () => void }) {
  const state = props.status?.applyNow
  const { approved = 0, handedBack = 0 } = state?.pending ?? {}
  const waiting = approved + handedBack
  if (!state || (state.action === null && waiting === 0)) return null
  const label = state.action === "resume" ? "Resume run" : state.action === "continue" ? "Continue run" : waiting > 0 ? `Apply now (${waiting})` : "Apply now"
  return (
    <Button onClick={props.onApply} disabled={state.action === null || props.busy !== null} title={state.reason ?? undefined}>
      {props.busy === "apply-now" ? <Spinner data-icon="inline-start" /> : <PlayIcon data-icon="inline-start" />}
      {label}
    </Button>
  )
}

/** What the agent is doing right now (#102), refreshed with the queue. */
function LiveLine({ status }: { status: LiveStatus | null }) {
  const run = status?.run
  if (!status || !run || run.status !== "running") {
    const reason = status?.applyNow.action === null && (status.applyNow.pending.approved + status.applyNow.pending.handedBack > 0) ? status.applyNow.reason : null
    return reason ? <p className="max-w-4xl text-sm text-muted-foreground">{reason}</p> : null
  }
  const job = status.applying[0]
  const counts = Object.entries(STATE_WORDS)
    .filter(([s]) => (status.counts[s] ?? 0) > 0)
    .map(([s, word]) => `${status.counts[s]} ${word}`)
    .join(" · ")
  return (
    <Well className="flex max-w-4xl flex-col gap-1 p-3 text-sm" aria-live="polite">
      <div className="flex flex-wrap items-center gap-2">
        <Spinner className="size-3.5 text-info" aria-hidden />
        <span className="font-medium">
          {job ? `Applying to ${[job.company, job.title].filter(Boolean).join(", ") || job.id}` : `${run.applyOnly ? "Apply-now run" : "Run"}: ${(PHASE_WORDS[run.phase] ?? run.phase).toLowerCase()}`}
        </span>
        {job?.handedBack ? <Badge variant="secondary">handed back</Badge> : null}
      </div>
      {job?.step || job?.page ? (
        <span className="truncate text-muted-foreground">{[job.step, job.page].filter(Boolean).join(" · ")}</span>
      ) : null}
      {counts ? <span className="text-muted-foreground">{counts}</span> : null}
    </Well>
  )
}

function LoadingList() {
  return (
    <div className="flex max-w-4xl flex-col gap-4" aria-busy>
      <Skeleton className="h-40 w-full" />
      <Skeleton className="h-40 w-full" />
    </div>
  )
}

function jobName(item: QueueItem): string {
  return [item.company, item.title].filter(Boolean).join(", ") || item.id
}

function flaggedAt(item: QueueItem): string | null {
  const at = item.flag?.at ?? item.updatedAt
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return null
  return `flagged ${d.toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}`
}

function runLine(queue: Queue | null): string {
  if (!queue) return "Loading the run"
  const run = queue.run
  if (!run) return "No run yet."
  const dry = run.dryRun ? "Dry run" : "Run"
  const phase = (PHASE_WORDS[run.phase] ?? run.phase).toLowerCase()
  if (run.status === "stopped") return `${dry} stopped while ${phase}${run.stopReason ? `: ${run.stopReason}` : ""}.`
  if (run.status === "finished") return `${dry} finished.`
  return `${dry} in progress: ${phase}.`
}

/** A job's state in the words the counts use. */
const STATE_WORDS: Record<string, string> = {
  submitted: "submitted",
  applying: "applying",
  released: "waiting",
  "needs-you": "need you",
  queued: "held for approval",
}

export default App
