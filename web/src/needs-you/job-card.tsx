// A job that needs the user: its card with the reason, the actions, and the loading placeholder.

import { Confirm } from "@/components/confirm"
import { useState } from "react"
import { CircleCheckIcon, ExternalLinkIcon, HandIcon, MonitorIcon, Trash2Icon } from "lucide-react"
import { api, type Queue, type QueueItem } from "@/api"
import { Well } from "@/components/frame"
import { OutcomeMark, outcomeOf } from "@/components/line-map"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"

const KIND_LABELS: Record<string, string> = {
  captcha: "CAPTCHA",
  login: "Login",
  "unknown-question": "Unknown question",
  "unknown-page": "Unknown page",
  "step-cap": "Too many steps",
  error: "Error",
}

export function JobCard(props: {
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
              The tab was closed. The agent refills the form up to this page in its next run and hands it to you.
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
            <Confirm title={`Remove ${jobName(item)}?`} about="The autopilot will not apply to it, now or later." confirm="Remove" onConfirm={props.onRemove}>
              <Button variant="ghost" className="mr-auto" disabled={busy !== null}>
                {busy === `remove:${item.id}` ? <Spinner data-icon="inline-start" /> : <Trash2Icon data-icon="inline-start" />}
                Remove
              </Button>
            </Confirm>
            <Button onClick={() => props.onDone(note)} disabled={busy !== null}>
              {busy === `done:${item.id}` ? <Spinner data-icon="inline-start" /> : <CircleCheckIcon data-icon="inline-start" />}
              Done
            </Button>
          </CardFooter>
        </>
      ) : (
        <CardFooter className="justify-end gap-2">
          <Confirm title={`Remove ${jobName(item)}?`} about="The autopilot will not apply to it, now or later." confirm="Remove" onConfirm={props.onRemove}>
            <Button variant="ghost" disabled={busy !== null}>
              {busy === `remove:${item.id}` ? <Spinner data-icon="inline-start" /> : <Trash2Icon data-icon="inline-start" />}
              Remove
            </Button>
          </Confirm>
        </CardFooter>
      )}
    </Card>
  )
}

export function LoadingList() {
  return (
    <div className="flex max-w-4xl flex-col gap-4" aria-busy>
      <Skeleton className="h-40 w-full" />
      <Skeleton className="h-40 w-full" />
    </div>
  )
}

export function jobName(item: QueueItem): string {
  return [item.company, item.title].filter(Boolean).join(", ") || item.id
}

function flaggedAt(item: QueueItem): string | null {
  const at = item.flag?.at ?? item.updatedAt
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return null
  return `flagged ${d.toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}`
}
