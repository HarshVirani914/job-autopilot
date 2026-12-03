import { lazy, Suspense, useEffect, useState } from "react"
import { flushSync } from "react-dom"
import { InboxIcon, OctagonXIcon } from "lucide-react"
import { Answers } from "@/core/answers-page"
import { core } from "@/core/api"
import { CoreNeedsYou } from "@/core/needs-you"
import { LibraryText } from "@/core/library-text-page"
import { usePoll } from "@/lib/use-poll"
import { ApplicationsPage } from "@/pages/applications"
import { FactsPage } from "@/pages/facts"
import { SettingsPage } from "@/pages/settings"
import { SourcesPage } from "@/pages/sources"
import { AgentsPage } from "@/pages/agents"
import { UploadsPage } from "@/pages/uploads"
import { AppSidebar } from "@/components/app-sidebar"
import { Breadcrumb, BreadcrumbItem, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from "@/components/ui/breadcrumb"
import { Separator } from "@/components/ui/separator"
import { SidebarInset, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar"
import { routeFromHash, SETTINGS_SECTIONS } from "@/routes"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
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

export function App() {
  const [route, setRoute] = useState(() => routeFromHash(window.location.hash))
  const [focus, setFocus] = useState(jobFromHash)

  useEffect(() => {
    const onHash = () =>
      changePage(() => {
        setRoute(routeFromHash(window.location.hash))
        setFocus(jobFromHash())
      })
    window.addEventListener("hashchange", onHash)
    return () => window.removeEventListener("hashchange", onHash)
  }, [])

  const waiting = usePoll(core.needsYou, POLL_MS)
  const status = usePoll(core.status, POLL_MS)
  const jobs = waiting.data?.jobs ?? []

  // Scroll a notification's job into view once its card is there.
  useEffect(() => {
    if (focus && waiting.data) document.getElementById(`job-${focus}`)?.scrollIntoView({ block: "center", behavior: "smooth" })
  }, [focus, waiting.data])

  return (
    <SidebarProvider>
      <AppSidebar route={route} needsYou={jobs.length} run={status.data?.run} unreachable={status.error !== null} />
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
          {route.view === "sources" ? <SourcesPage /> : null}
          {route.view === "applications" ? <ApplicationsPage /> : null}
          {route.view === "facts" ? <FactsPage /> : null}
          {route.view === "answers" ? <Answers /> : null}
          {route.view === "library-text" ? <LibraryText /> : null}
          {route.view === "uploads" ? <UploadsPage /> : null}
          {route.view === "agents" ? <AgentsPage /> : null}
          {route.view === "settings" ? <SettingsPage tab={route.tab} /> : null}
          {route.view === "needs-you" ? (
            <>
              <header className="flex flex-col gap-1">
                <h1 className="text-2xl font-semibold">Needs you</h1>
                <p className="max-w-2xl text-sm text-muted-foreground">Jobs that wait for your decision.</p>
              </header>
              {waiting.error ? (
                <Alert variant="destructive">
                  <OctagonXIcon />
                  <AlertTitle>Could not load the jobs waiting for a decision</AlertTitle>
                  <AlertDescription>{waiting.error} The page tries again every few seconds.</AlertDescription>
                </Alert>
              ) : null}
              {waiting.data === null && !waiting.error ? <Skeleton className="h-40 max-w-4xl" /> : null}
              {waiting.data && jobs.length === 0 ? (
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
              <CoreNeedsYou jobs={jobs} onDecided={waiting.refresh} />
            </>
          ) : null}
        </div>
      </SidebarInset>
    </SidebarProvider>
  )
}

export default App
