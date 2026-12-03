
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { InboxIcon, MonitorIcon, OctagonXIcon } from "lucide-react"
import { api, type LiveStatus, type Queue, type QueueItem } from "@/api"
import { core } from "@/core/api"
import { CoreNeedsYou } from "@/core/needs-you"
import { usePoll } from "@/lib/use-poll"
import { ApplicationsPage } from "@/pages/applications"
import { FactsPage } from "@/pages/facts"
import { HistoryNightsPage } from "@/pages/history"
import { LibraryPage } from "@/pages/library"
import { PipelinePage } from "@/pages/pipeline"
import { SettingsPage } from "@/pages/settings"
import { SourcesPage } from "@/pages/sources"
import { AgentsPage } from "@/pages/agents"
import { UploadsPage } from "@/pages/uploads"
import { PHASE_WORDS, StopNight, TonightPage } from "@/pages/tonight"
import { NoticeAlert } from "@/components/frame"
import { AppSidebar } from "@/components/app-sidebar"
import { Breadcrumb, BreadcrumbItem, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@/components/ui/breadcrumb"
import { Separator } from "@/components/ui/separator"
import { SidebarInset, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar"
import { routeFromHash, SETTINGS_SECTIONS } from "@/routes"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { JobCard, LoadingList, jobName } from "@/needs-you/job-card"
import { ApplyNowButton, LiveLine } from "@/needs-you/live"

import { Skeleton } from "@/components/ui/skeleton"

// The graph library is large and only the home draws with it.
const WorkflowPage = lazy(() => import("@/pages/workflow").then((m) => ({ default: m.WorkflowPage })))

const POLL_MS = 5000

/** Changes the page with a cross-fade where the browser has View Transitions and motion is welcome. */
function changePage(update: () => void) {
  const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown }
  if (doc.startViewTransition && window.matchMedia("(prefers-reduced-motion: no-preference)").matches) doc.startViewTransition(() => flushSync(update))
  else update()
}

// A notification's click opens #job=<id>: that job's card, in the needs-you view.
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
  const [route, setRoute] = useState(() => routeFromHash(window.location.hash))
  const [focus, setFocus] = useState(jobFromHash)
  const [status, setStatus] = useState<LiveStatus | null>(null)
  const applyingBefore = useRef<Set<string>>(new Set())

  useEffect(() => {
    const onHash = () =>
      changePage(() => {
        setRoute(routeFromHash(window.location.hash))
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
  // on-demand stack up, or start it again after it went idle.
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

  const removeJob = (item: QueueItem) =>
    act(`remove:${item.id}`, async () => {
      await api.remove(item.id)
      return { tone: "info", title: "Removed", text: `${jobName(item)} is skipped for good; no run will apply to it.` }
    })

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

  const waiting = usePoll(core.needsYou, POLL_MS)
  const decisions = waiting.data?.jobs ?? []
  const count = (queue?.items.length ?? 0) + decisions.length

  return (
    <SidebarProvider>
      <AppSidebar route={route} needsYou={count} status={status} unreachable={loadError !== null} />
      <SidebarInset className="min-w-0">
        <header className="flex h-12 shrink-0 items-center gap-2 border-b px-4">
          <SidebarTrigger className="-ml-1" />
          <Separator orientation="vertical" className="mr-1 data-vertical:h-4 data-vertical:self-center" />
          <Breadcrumb>
            <BreadcrumbList>
              <BreadcrumbItem className="hidden md:block">{route.view === "settings" ? "Settings" : route.group}</BreadcrumbItem>
              <BreadcrumbSeparator className="hidden md:block" />
              <BreadcrumbItem>
                <BreadcrumbPage>{route.view === "settings" ? (SETTINGS_SECTIONS.find((x) => x.id === route.tab)?.label ?? "What to look for") : route.label}</BreadcrumbPage>
              </BreadcrumbItem>
            </BreadcrumbList>
          </Breadcrumb>
        </header>
      <div className="flex min-w-0 flex-1 flex-col gap-6 p-4 md:p-8" style={{ viewTransitionName: "main" }}>
        {route.view === "workflow" ? (
          <Suspense fallback={<Skeleton className="h-96" />}>
            <WorkflowPage />
          </Suspense>
        ) : null}
        {route.view === "run" ? <TonightPage /> : null}
        {route.view === "pipeline" ? <PipelinePage /> : null}
        {route.view === "sources" ? <SourcesPage /> : null}
        {route.view === "applications" ? <ApplicationsPage /> : null}
        {route.view === "facts" ? <FactsPage /> : null}
        {route.view === "uploads" ? <UploadsPage /> : null}
        {route.view === "agents" ? <AgentsPage /> : null}
        {route.view === "library" ? <LibraryPage tab={route.tab} /> : null}
        {route.view === "history" ? <HistoryNightsPage tab={route.tab} /> : null}
        {route.view === "settings" ? <SettingsPage tab={route.tab} /> : null}
        {route.view === "needs-you" ? (
          <>
            <header className="flex flex-wrap items-start justify-between gap-4">
              <div className="flex flex-col gap-1">
                <h1 className="text-2xl font-semibold">Needs you</h1>
                <p className="max-w-2xl text-sm text-muted-foreground">{queue && !queue.run ? "Jobs that wait for your decision." : runLine(queue)}</p>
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
            <CoreNeedsYou jobs={decisions} onDecided={waiting.refresh} />
            {waiting.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the jobs waiting for a decision", text: waiting.error }} /> : null}
            {queue && queue.items.length > 0 ? (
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
      </div>
      </SidebarInset>
    </SidebarProvider>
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
