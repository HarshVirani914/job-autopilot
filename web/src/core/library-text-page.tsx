// Proposed library text: sentences an agent wrote for one application that wait for the user.

import { useState } from "react"
import { BookOpenTextIcon, CheckIcon, PencilIcon, XIcon } from "lucide-react"
import { core, type ProvisionalItem } from "@/core/api"
import { PageHeader } from "@/components/frame"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { useLoad, useAction, NoticeAlert, LoadState, Nothing } from "@/components/shared"

export function LibraryText() {
  return (
    <div className="flex max-w-4xl flex-col gap-5">
      <PageHeader title="New library text">The agent only writes from facts you approved. Text it needed and did not have waits here until you approve it into your library.</PageHeader>
      <ProvisionalPage />
    </div>
  )
}

function ProvisionalPage() {
  const { data, error, reload } = useLoad(core.provisional)
  const { busy, notice, run } = useAction(reload)
  const items = data?.items ?? []
  return (
    <div className="flex flex-col gap-4">
      <NoticeAlert notice={notice} />
      <LoadState error={error} loading={data === null} />
      {data && items.length === 0 ? (
        <Nothing icon={BookOpenTextIcon} title="No provisional text" text="New sentences the agents wrote for one application wait here for you to approve, edit or reject." />
      ) : null}
      {items.map((item) => (
        <ProvisionalCard
          key={item.id}
          item={item}
          busy={busy}
          onDecide={(action, edits) =>
            void run(`${action}:${item.id}`, async () => {
              await (action === "approve" ? core.approveProvisional(item.id, edits) : core.rejectProvisional(item.id))
              return action === "approve"
                ? { tone: "info", title: "Promoted into the library", text: `${item.id} is now approved library text.` }
                : { tone: "info", title: "Rejected", text: `${item.id} was removed from provisional.yml.` }
            })
          }
        />
      ))}
    </div>
  )
}

function ProvisionalCard(props: {
  item: ProvisionalItem
  busy: string | null
  onDecide: (action: "approve" | "reject", edits: { en?: string; de?: string }) => void
}) {
  const { item, busy } = props
  const [editing, setEditing] = useState(false)
  const [en, setEn] = useState(item.en ?? "")
  const [de, setDe] = useState(item.de ?? "")
  const edits = () => ({ ...(item.en !== null ? { en } : {}), ...(item.de !== null ? { de } : {}) })
  return (
    <Card>
      <CardHeader>
        <CardTitle className="font-mono text-sm">{item.id}</CardTitle>
        <CardDescription>{[item.kind, item.story, `for ${item.for_app}`].filter(Boolean).join(" · ")}</CardDescription>
        <CardAction>{item.critical ? <Badge variant="destructive">Critical</Badge> : <Badge variant="outline">Provisional</Badge>}</CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 text-sm">
        {editing ? (
          <FieldGroup>
            {item.en !== null ? (
              <Field>
                <FieldLabel htmlFor={`${item.id}-en`}>English</FieldLabel>
                <Textarea id={`${item.id}-en`} value={en} onChange={(e) => setEn(e.target.value)} />
              </Field>
            ) : null}
            {item.de !== null ? (
              <Field>
                <FieldLabel htmlFor={`${item.id}-de`}>German</FieldLabel>
                <Textarea id={`${item.id}-de`} value={de} onChange={(e) => setDe(e.target.value)} />
              </Field>
            ) : null}
          </FieldGroup>
        ) : (
          <>
            {item.en ? <p>{item.en}</p> : null}
            {item.de ? <p lang="de">{item.de}</p> : null}
          </>
        )}
        <p className="text-muted-foreground">Sources: {item.sources.join(", ") || "none"}</p>
      </CardContent>
      <CardFooter className="justify-end gap-2">
        <Button variant="ghost" disabled={busy !== null} onClick={() => props.onDecide("reject", {})}>
          {busy === `reject:${item.id}` ? <Spinner data-icon="inline-start" /> : <XIcon data-icon="inline-start" />}
          Reject
        </Button>
        {editing ? null : (
          <Button variant="outline" disabled={busy !== null} onClick={() => setEditing(true)}>
            <PencilIcon data-icon="inline-start" />
            Edit
          </Button>
        )}
        <Button disabled={busy !== null} onClick={() => props.onDecide("approve", editing ? edits() : {})}>
          {busy === `approve:${item.id}` ? <Spinner data-icon="inline-start" /> : <CheckIcon data-icon="inline-start" />}
          {editing ? "Approve edited" : "Approve"}
        </Button>
      </CardFooter>
    </Card>
  )
}
