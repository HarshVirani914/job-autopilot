
import { useCallback, useEffect, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { BookOpenTextIcon, HistoryIcon, InboxIcon, KanbanSquareIcon, MoonStarIcon, SlidersHorizontalIcon, MonitorIcon, OctagonXIcon, type LucideIcon } from "lucide-react"
import { api, type LiveStatus, type Queue, type QueueItem } from "@/api"
import { HistoryNightsPage } from "@/pages/history"
import { LibraryPage } from "@/pages/library"
import { PipelinePage } from "@/pages/pipeline"
import { SettingsPage } from "@/pages/settings"
import { PHASE_WORDS, StopNight, TonightPage } from "@/pages/tonight"
import { NoticeAlert } from "@/components/frame"
import { cn } from "@/lib/utils"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { JobCard, LoadingList, jobName } from "@/needs-you/job-card"
import { ApplyNowButton, LiveLine } from "@/needs-you/live"


const POLL_MS = 5000

// The dashboard's pages. The address's hash names the page, so a link or reload keeps it;
// the review UI's older page names still lead to the page that now holds them.
const VIEWS: { id: string; label: string; icon: LucideIcon }[] = [
  { id: "tonight", label: "Tonight", icon: MoonStarIcon },
  { id: "needs-you", label: "Needs you", icon: InboxIcon },
  { id: "pipeline", label: "Pipeline", icon: KanbanSquareIcon },
  { id: "library", label: "Library and answers", icon: BookOpenTextIcon },
  { id: "history", label: "History", icon: HistoryIcon },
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
          <svg aria-hidden viewBox="0 0 256 256" className="size-5">
            <path fill="#ff4d1f" d="M12.02 145.77A116 116 0 1 1 243.98 145.77ZM12.54 159.15H243.46A116 116 0 0 1 236.83 188.15H19.17A116 116 0 0 1 12.54 159.15ZM25.09 201.54H230.91A116 116 0 0 1 215.77 223.85H40.23A116 116 0 0 1 25.09 201.54Z" />
          </svg>
          <span className="text-sm font-semibold">Otium</span>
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

export default App
