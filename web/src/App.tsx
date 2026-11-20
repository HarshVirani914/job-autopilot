import { useCallback, useEffect, useState } from "react"
import {
  BookOpenTextIcon,
  CircleCheckIcon,
  ExternalLinkIcon,
  HandIcon,
  HistoryIcon,
  InboxIcon,
  KeyRoundIcon,
  ListChecksIcon,
  MessageSquareTextIcon,
  MonitorIcon,
  OctagonXIcon,
  ScrollTextIcon,
  type LucideIcon,
} from "lucide-react"

import { api, type Queue, type QueueItem } from "@/api"
import { AnswersPage, HistoryPage, ProvisionalPage, QueuedPage, SummaryPage, VaultPage } from "@/morning"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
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
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"

const POLL_MS = 5000

// The views of the review UI: the needs-you queue (#24) and the morning review (#25).
// The address's hash names the view, so a link or reload keeps it.
const VIEWS: { id: string; label: string; icon: LucideIcon; intro: string }[] = [
  { id: "needs-you", label: "Needs you", icon: InboxIcon, intro: "" },
  { id: "summary", label: "Run summary", icon: ScrollTextIcon, intro: "What each night did: submitted with proof, queued, flagged, errors, and the time and tokens it used." },
  { id: "provisional", label: "Provisional text", icon: BookOpenTextIcon, intro: "New library text written for one application. Approved text is promoted into your library." },
  { id: "queued", label: "Queued jobs", icon: ListChecksIcon, intro: "Drafted jobs the overnight gate held for you. Approved ones are submitted on the next night's run." },
  { id: "answers", label: "Answers", icon: MessageSquareTextIcon, intro: "Questions flagged jobs asked that answers.yml does not answer yet. Answer once; it is used from then on." },
  { id: "vault", label: "Vault", icon: KeyRoundIcon, intro: "The accounts the agent created, with their generated passwords." },
  { id: "history", label: "Tracker history", icon: HistoryIcon, intro: "Your tracker and the employer replies the pipeline has read." },
]

const viewFromHash = (): string => {
  const id = window.location.hash.replace(/^#\/?/, "")
  return VIEWS.some((v) => v.id === id) ? id : "needs-you"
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

  useEffect(() => {
    const onHash = () => setView(viewFromHash())
    window.addEventListener("hashchange", onHash)
    return () => window.removeEventListener("hashchange", onHash)
  }, [])

  const refresh = useCallback(async () => {
    try {
      setQueue(await api.queue())
      setLoadError(null)
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
    }
  }, [])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => void refresh(), POLL_MS)
    return () => window.clearInterval(timer)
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

  const done = (item: QueueItem) =>
    act(`done:${item.id}`, async () => {
      await api.done(item.id)
      return { tone: "info", title: "Handed back", text: `The agent finishes ${jobName(item)} from the page you left it on.` }
    })

  const stop = () =>
    act("stop", async () => {
      const { run } = await api.stop()
      return { tone: "info", title: "Run stopped", text: `Stopped in ${run.phase}. Resume it from Hermes when you are ready.` }
    })

  const count = queue?.items.length ?? 0
  const current = VIEWS.find((v) => v.id === view) ?? VIEWS[0]!

  return (
    <div className="flex min-h-svh flex-col bg-background text-foreground md:flex-row">
      <aside className="flex shrink-0 flex-col gap-4 border-b p-4 md:w-60 md:border-r md:border-b-0">
        <div className="flex items-center gap-2 px-2">
          <span className="text-sm font-semibold">Job Autopilot</span>
          <span className="text-sm text-muted-foreground">review</span>
        </div>
        <nav aria-label="Review" className="flex gap-1 overflow-x-auto md:flex-col">
          {VIEWS.map((v) => (
            <Button
              key={v.id}
              variant={v.id === view ? "secondary" : "ghost"}
              className="justify-start"
              aria-current={v.id === view ? "page" : undefined}
              render={<a href={`#${v.id}`} />}
            >
              <v.icon data-icon="inline-start" />
              {v.label}
              {v.id === "needs-you" && count > 0 ? (
                <Badge variant="outline" className="ml-auto">
                  {count}
                </Badge>
              ) : null}
            </Button>
          ))}
        </nav>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col gap-6 p-4 md:p-8">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex flex-col gap-1">
            <h1 className="text-xl font-semibold">{current.label}</h1>
            <p className="max-w-2xl text-sm text-muted-foreground">{view === "needs-you" ? runLine(queue) : current.intro}</p>
          </div>
          <div className="flex items-center gap-2">
            {queue?.novncUrl ? (
              <Button variant="outline" render={<a href={queue.novncUrl} target="autopilot-novnc" rel="noopener" />}>
                <MonitorIcon data-icon="inline-start" />
                Open browser
              </Button>
            ) : null}
            <StopButton disabled={queue?.run?.status !== "running" || busy !== null} busy={busy === "stop"} onStop={stop} />
          </div>
        </header>

        {notice ? (
          <Alert variant={notice.tone === "error" ? "destructive" : "default"}>
            {notice.tone === "error" ? <OctagonXIcon /> : <CircleCheckIcon />}
            <AlertTitle>{notice.title}</AlertTitle>
            <AlertDescription>{notice.text}</AlertDescription>
          </Alert>
        ) : null}
        {loadError ? (
          <Alert variant="destructive">
            <OctagonXIcon />
            <AlertTitle>The review server cannot be reached</AlertTitle>
            <AlertDescription>{loadError} The page tries again every few seconds.</AlertDescription>
          </Alert>
        ) : null}

        {view !== "needs-you" ? (
          <div className="flex max-w-4xl flex-col gap-6">
            <MorningView id={view} />
          </div>
        ) : null}
        {view === "needs-you" && queue === null && !loadError ? <LoadingList /> : null}
        {view === "needs-you" && queue && count === 0 ? (
          <Empty className="max-w-4xl flex-none border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <InboxIcon />
              </EmptyMedia>
              <EmptyTitle>Nothing needs you</EmptyTitle>
              <EmptyDescription>Jobs the agent cannot finish alone appear here, with the reason and the page it stopped on.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : null}
        {view === "needs-you" && queue && count > 0 ? (
          <ul className="flex max-w-4xl flex-col gap-4">
            {queue.items.map((item) => (
              <li key={item.id}>
                <JobCard
                  item={item}
                  queue={queue}
                  busy={busy}
                  onResolve={() => void resolve(item)}
                  onDone={() => void done(item)}
                />
              </li>
            ))}
          </ul>
        ) : null}
      </main>
    </div>
  )
}

function JobCard(props: { item: QueueItem; queue: Queue; busy: string | null; onResolve: () => void; onDone: () => void }) {
  const { item, queue, busy } = props
  const held = item.heldSince !== null
  const otherHeld = queue.held !== null && queue.held !== item.id
  const finished = queue.run?.status === "finished"
  const kind = item.flag?.kind ?? null
  const page = item.flag?.url ?? item.applyUrl

  return (
    <Card>
      <CardHeader>
        <CardTitle>{jobName(item)}</CardTitle>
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
      <CardContent className="flex flex-col gap-4 sm:flex-row">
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
              The tab is in front in the browser and the agent leaves it alone. Press Done when the page is ready for the agent again.
            </p>
          ) : null}
          {item.status === "refilling" ? (
            <p className="text-muted-foreground">
              The tab was closed. The agent refills the form up to this page in the run window and hands it to you.
            </p>
          ) : null}
        </div>
      </CardContent>
      {item.status === "needs-you" ? (
        <>
          <CardFooter className="justify-end gap-2">
            {finished ? <span className="mr-auto text-sm text-muted-foreground">The run is finished; this job carries over with the morning review.</span> : null}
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
              <Button variant="outline" onClick={props.onResolve} disabled={busy !== null || otherHeld || finished}>
                {busy === `resolve:${item.id}` ? <Spinner data-icon="inline-start" /> : <HandIcon data-icon="inline-start" />}
                Resolve
              </Button>
            )}
            <Button onClick={props.onDone} disabled={busy !== null || finished}>
              {busy === `done:${item.id}` ? <Spinner data-icon="inline-start" /> : <CircleCheckIcon data-icon="inline-start" />}
              Done
            </Button>
          </CardFooter>
        </>
      ) : null}
    </Card>
  )
}

function MorningView({ id }: { id: string }) {
  switch (id) {
    case "summary":
      return <SummaryPage />
    case "provisional":
      return <ProvisionalPage />
    case "queued":
      return <QueuedPage />
    case "answers":
      return <AnswersPage />
    case "vault":
      return <VaultPage />
    case "history":
      return <HistoryPage />
    default:
      return null
  }
}

function StopButton(props: { disabled: boolean; busy: boolean; onStop: () => void }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger
        render={
          <Button variant="destructive" disabled={props.disabled}>
            {props.busy ? <Spinner data-icon="inline-start" /> : <OctagonXIcon data-icon="inline-start" />}
            Stop run
          </Button>
        }
      />
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Stop the run?</AlertDialogTitle>
          <AlertDialogDescription>
            Every agent stops at once and the browser closes to them. Nothing is lost: resume the run from Hermes to carry on.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Keep running</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={props.onStop}>
            Stop run
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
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
  if (run.status === "stopped") return `${dry} stopped in ${run.phase}${run.stopReason ? `: ${run.stopReason}` : ""}.`
  if (run.status === "finished") return `${dry} finished.`
  return `${dry} in progress, phase ${run.phase}.`
}

export default App
