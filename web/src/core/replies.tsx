// Employer replies on the Applications page: ask for a read of the mailbox, see when it was
// last read, and place the mails the service could not tie to one application.

import { useState } from "react"
import { MailIcon } from "lucide-react"

import { core, type Reply } from "@/core/api"
import { NoticeAlert, errorText, type Notice } from "@/components/frame"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { usePoll } from "@/lib/use-poll"

const READS: Record<Reply["class"], string> = { confirmation: "a confirmation", rejection: "a rejection", "interview-invite": "an interview invite", other: "a reply" }
const when = (at: string) => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })

export function Replies({ onChanged }: { onChanged: () => Promise<void> }) {
  const list = usePoll(core.replies, 5000)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice>(null)
  const mail = list.data?.mail
  const asking = !!mail?.requestedAt && (!mail.readAt || mail.requestedAt > mail.readAt)
  const open = list.data?.replies.filter((r) => r.outcome === "to_confirm") ?? []

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await work()
      setNotice(null)
      await Promise.all([list.refresh(), onChanged()])
    } catch (error) {
      setNotice({ tone: "error", title: "That did not work", text: errorText(error) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="flex flex-col gap-3" aria-label="Employer replies">
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="outline" size="sm" disabled={busy || asking} onClick={() => void run(core.readReplies)}>
          <MailIcon data-icon="inline-start" />
          Read the mail
        </Button>
        <span className="text-sm text-muted-foreground" role="status">
          {asking ? "Waiting for the Otium service to read the mailbox." : mail?.readAt ? `Mailbox last read ${when(mail.readAt)}.` : "The mailbox has not been read yet."}
        </span>
      </div>
      <NoticeAlert notice={notice ?? (mail?.error ? { tone: "error", title: "The mailbox could not be read", text: mail.error } : null)} />
      {open.map((reply) => (
        <Card key={reply.id}>
          <CardHeader>
            <CardTitle>Which application is this mail about?</CardTitle>
            <CardDescription>
              From {reply.from}, {when(reply.receivedAt)}, reads as {READS[reply.class]}.
            </CardDescription>
            <CardAction>
              <Badge variant="outline">To place</Badge>
            </CardAction>
          </CardHeader>
          <CardFooter className="flex flex-wrap gap-2">
            {reply.candidates.map((c) => (
              <Button key={c.id} size="sm" variant="outline" disabled={busy} onClick={() => void run(() => core.settleReply(reply.id, c.id))}>
                {c.company}, {c.role}
              </Button>
            ))}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => core.settleReply(reply.id))}>
              None of these
            </Button>
          </CardFooter>
        </Card>
      ))}
    </section>
  )
}
