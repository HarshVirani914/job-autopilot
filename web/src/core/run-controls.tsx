// Starting, stopping, resuming and closing a run of the new core from the dashboard, and the
// preflight checklist while none is open. The refusals shown are the commands' own.

import { useState } from "react"
import { CircleCheckIcon, CircleXIcon, FlaskConicalIcon, PlayIcon, SquareIcon, ArchiveIcon, type LucideIcon } from "lucide-react"

import { NoticeAlert, errorText, type Notice } from "@/components/frame"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { core, type Preflight, type Run } from "@/core/api"
import { stageWords } from "@/core/words"
import { usePoll } from "@/lib/use-poll"

export function RunControls({ run, onChanged }: { run: Run | null; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice>(null)

  const act = async (key: string, work: () => Promise<unknown>) => {
    setBusy(key)
    setNotice(null)
    try {
      await work()
    } catch (error) {
      setNotice({ tone: "error", title: "That did not work", text: errorText(error) })
    } finally {
      setBusy(null)
      await onChanged()
    }
  }
  const icon = (key: string, Icon: LucideIcon) => (busy === key ? <Spinner data-icon="inline-start" /> : <Icon data-icon="inline-start" />)
  const open = run !== null && run.status !== "closed"

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {!open ? (
          <>
            <Button variant="outline" disabled={busy !== null} onClick={() => void act("dry", () => core.start(true))}>
              {icon("dry", FlaskConicalIcon)}
              Start a dry run
            </Button>
            <Confirm title="Start a live run?" about="The agent submits real applications. A dry run does everything but the last click." confirm="Start the live run" onConfirm={() => void act("live", () => core.start(false))}>
              <Button disabled={busy !== null}>
                {icon("live", PlayIcon)}
                Start a live run
              </Button>
            </Confirm>
          </>
        ) : null}
        {run?.status === "running" ? (
          <Button variant="outline" className="border-destructive/50 text-destructive hover:bg-destructive/10" disabled={busy !== null} onClick={() => void act("stop", () => core.run("stop_run"))}>
            {icon("stop", SquareIcon)}
            Stop the run
          </Button>
        ) : null}
        {run?.status === "stopped" ? (
          <>
            <Button disabled={busy !== null} onClick={() => void act("resume", () => core.run("resume_run"))}>
              {icon("resume", PlayIcon)}
              Resume
            </Button>
            <Confirm title="Close this run for good?" about="A closed run is never resumed. Jobs it did not finish carry over to the next one." confirm="Close the run" onConfirm={() => void act("close", () => core.run("close_run"))}>
              <Button variant="outline" disabled={busy !== null}>
                {icon("close", ArchiveIcon)}
                Close the run
              </Button>
            </Confirm>
          </>
        ) : null}
      </div>
      <NoticeAlert notice={notice} />
      {!open ? <Checklist /> : null}
    </div>
  )
}

function Confirm({ title, about, confirm, onConfirm, children }: { title: string; about: string; confirm: string; onConfirm: () => void; children: React.ReactElement<Record<string, unknown>> }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger render={children} />
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{about}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Not now</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>{confirm}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function Checklist() {
  const result = usePoll(core.preflight, 15000)
  const preflight: Preflight | undefined = result.data?.preflight
  if (!preflight) return result.error ? <NoticeAlert notice={{ tone: "error", title: "Could not run the preflight checks", text: result.error }} /> : null
  const failed = preflight.checks.filter((c) => !c.ok)
  return (
    <section aria-label="Preflight" className="flex flex-col gap-2 rounded-lg border bg-card p-3 text-sm">
      <h2 className="font-medium">{preflight.ok ? (failed.length === 0 ? "Ready to run" : "Ready to run, with something left out") : "Not ready to run"}</h2>
      <ul className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
        {preflight.checks.map((c) => (
          <li key={c.name} className="flex gap-2">
            {c.ok ? <CircleCheckIcon aria-label="Passed" className="mt-0.5 size-4 shrink-0 text-success" /> : <CircleXIcon aria-label="Failed" className={`mt-0.5 size-4 shrink-0 ${c.required ? "text-destructive" : "text-warning"}`} />}
            <span className="min-w-0">
              {stageWords(c.name)}
              {c.ok ? null : <span className="block break-words text-xs text-muted-foreground">{c.detail} {c.fix}</span>}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}
