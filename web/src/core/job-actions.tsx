// What the user can do with one job where they look at it: approve, hand back or retry the one
// that waits, skip it, or drop it with its cause. The commands decide what is allowed.

import { useState } from "react"
import { CheckIcon, RotateCwIcon, Trash2Icon, Undo2Icon, XIcon } from "lucide-react"

import { NoticeAlert, errorText, type Notice } from "@/components/frame"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { DROP_CAUSES, core, type JobCommand, type JobRecord } from "@/core/api"
import { stageWords } from "@/core/words"

const OVER = ["applied", "closed", "skipped"]

export function JobActions({ record, onDone }: { record: JobRecord; onDone: () => Promise<void> }) {
  const [note, setNote] = useState("")
  const [cause, setCause] = useState<string>("other")
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  const { job, progress } = record
  if (!progress || OVER.includes(progress.state)) return null

  const act = async (key: string, work: () => Promise<unknown>, said: string) => {
    setBusy(key)
    try {
      await work()
      setNotice({ tone: "info", title: said, text: "" })
      setNote("")
    } catch (error) {
      setNotice({ tone: "error", title: "That did not work", text: errorText(error) })
    } finally {
      setBusy(null)
      await onDone()
    }
  }
  const button = (command: JobCommand, label: string, said: string, Icon: typeof CheckIcon, variant: "default" | "outline" = "default") => (
    <Button size="sm" variant={variant} disabled={busy !== null} onClick={() => void act(command, () => core.decide(command, job.id, note), said)}>
      {busy === command ? <Spinner data-icon="inline-start" /> : <Icon data-icon="inline-start" />}
      {label}
    </Button>
  )

  return (
    <section className="flex flex-col gap-2" aria-label="What you can do with this job">
      <h3 className="font-medium">Decide</h3>
      <Textarea aria-label="Note for the record" placeholder="Note for the record (needed to drop)" value={note} onChange={(e) => setNote(e.target.value)} />
      <div className="flex flex-wrap items-center gap-2">
        {progress.state === "needs_you" && progress.approval === "asked" ? button("approve_job", "Approve", "Approved", CheckIcon) : null}
        {progress.state === "needs_you" && progress.approval !== "asked" ? button("hand_back_job", "Hand back", "Handed back", Undo2Icon) : null}
        {progress.state === "retrying" ? button("retry_job", "Retry now", "Retrying", RotateCwIcon) : null}
        {button("skip_job", "Skip", "Skipped", XIcon, "outline")}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Select value={cause} onValueChange={(v) => v && setCause(v)}>
          <SelectTrigger size="sm" aria-label="Why the job is dropped">
            <SelectValue>{stageWords(cause)}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {DROP_CAUSES.map((c) => (
              <SelectItem key={c} value={c}>{stageWords(c)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button size="sm" variant="outline" disabled={busy !== null || !note.trim()} onClick={() => void act("drop_job", () => core.drop(job.id, cause, note), "Dropped")}>
          {busy === "drop_job" ? <Spinner data-icon="inline-start" /> : <Trash2Icon data-icon="inline-start" />}
          Drop
        </Button>
      </div>
      <NoticeAlert notice={notice} />
    </section>
  )
}
