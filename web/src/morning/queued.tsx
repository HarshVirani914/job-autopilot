// Queued jobs: what is waiting to be applied to.

import { CheckIcon, ListChecksIcon, SkipForwardIcon } from "lucide-react"
import { morning, type QueuedJob } from "@/api"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Spinner } from "@/components/ui/spinner"
import { useLoad, useAction, NoticeAlert, LoadState, Nothing, Section, name, when, ExternalLink } from "@/morning/shared"

export function QueuedPage() {
  const { data, error, reload } = useLoad(morning.queued)
  const { busy, notice, run } = useAction(reload)
  const items = data?.items ?? []
  const open = items.filter((i) => i.decision === null)
  const decided = items.filter((i) => i.decision !== null)
  const decide = (item: QueuedJob, decision: "approve" | "skip") =>
    void run(`${decision}:${item.id}`, async () => {
      await morning.decideQueued(item.id, decision)
      return decision === "approve"
        ? { tone: "info", title: "Approved", text: `${name(item)} goes out with the next live run. Press Apply now to send it right away.` }
        : { tone: "info", title: "Skipped", text: `${name(item)} will not be applied to, and its tracker row is Skipped.` }
    })
  return (
    <div className="flex flex-col gap-6">
      <NoticeAlert notice={notice} />
      <LoadState error={error} loading={data === null} />
      {data && open.length === 0 ? (
        <Nothing icon={ListChecksIcon} title="No queued jobs" text="Drafted jobs that did not pass the overnight gate wait here for one click. Approved ones go out with the next live run, or right away with Apply now." />
      ) : null}
      {open.map((item) => (
        <Card key={item.id}>
          <CardHeader>
            <CardTitle>{name(item)}</CardTitle>
            <CardDescription>{[item.location, item.folder, item.dryRun ? "queued in a dry run" : null].filter(Boolean).join(" · ")}</CardDescription>
            <CardAction><Badge variant="secondary">Queued</Badge></CardAction>
          </CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm">
            <p>{item.reason}</p>
            {item.applyUrl ? <ExternalLink href={item.applyUrl} /> : null}
          </CardContent>
          <CardFooter className="justify-end gap-2">
            <Button variant="ghost" disabled={busy !== null} onClick={() => decide(item, "skip")}>
              {busy === `skip:${item.id}` ? <Spinner data-icon="inline-start" /> : <SkipForwardIcon data-icon="inline-start" />}
              Skip
            </Button>
            <Button
              disabled={busy !== null}
              onClick={() => decide(item, "approve")}
            >
              {busy === `approve:${item.id}` ? <Spinner data-icon="inline-start" /> : <CheckIcon data-icon="inline-start" />}
              Approve for the next run
            </Button>
          </CardFooter>
        </Card>
      ))}
      {decided.length > 0 ? (
        <Section title="Decided" count={decided.length}>
          <ul className="flex flex-col divide-y rounded-lg border">
            {decided.map((item) => (
              <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                <span className="font-medium">{name(item)}</span>
                <span className="text-muted-foreground">
                  {item.decision === "skipped"
                    ? `Skipped ${when(item.decidedAt)}`
                    : item.releasedInRun
                      ? `Released ${when(item.releasedAt)}`
                      : `Approved ${when(item.decidedAt)}, goes out with Apply now or the next run`}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
    </div>
  )
}
