// Applications: the tracker view of the ledger. Every application, made by the user or by
// Otium; open a row to record what happened since, the contacts, notes and when to follow up.

import { useState } from "react"
import { ExternalLinkIcon, PlusIcon, RefreshCwIcon } from "lucide-react"

import { core, type Application } from "@/core/api"
import { NoticeAlert, PageHeader, errorText, type Notice } from "@/components/frame"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Textarea } from "@/components/ui/textarea"
import { usePoll } from "@/lib/use-poll"

const STATUSES = ["Applied", "Replied", "Interviewing", "Offer", "Rejected", "Ghosted", "Withdrawn"]
const label = (status: string) => (status === "Interviewing" ? "Interview" : status)
const today = () => new Date().toLocaleDateString("sv")

export function ApplicationsPage() {
  const list = usePoll(core.applications, 10000)
  const [openId, setOpenId] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice>(null)
  const rows = list.data?.applications ?? []
  const open = rows.find((a) => a.id === openId) ?? null

  const run = async (work: () => Promise<unknown>, said: string): Promise<boolean> => {
    setBusy(true)
    try {
      await work()
      setNotice({ tone: "info", title: said, text: "" })
      await list.refresh()
      return true
    } catch (error) {
      setNotice({ tone: "error", title: "That did not work", text: errorText(error) })
      return false
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title="Applications">Every application, yours and Otium's. Open one to record what happened since you applied.</PageHeader>
        <div className="flex gap-2">
          <Button variant="outline" disabled={busy} onClick={() => void run(core.importLedger, "Read the tracker again")}>
            <RefreshCwIcon data-icon="inline-start" />
            Read the tracker
          </Button>
          <Button disabled={busy} aria-expanded={adding} onClick={() => setAdding((a) => !a)}>
            <PlusIcon data-icon="inline-start" />
            Add application
          </Button>
        </div>
      </div>
      <NoticeAlert notice={notice ?? (list.error ? { tone: "error", title: "Could not load the applications", text: list.error } : null)} />
      {adding ? <AddForm busy={busy} onAdd={async (a) => { if (await run(() => core.add(a), "Added")) setAdding(false) }} /> : null}
      {!list.data && !list.error ? <Skeleton className="h-48" /> : null}
      {list.data && rows.length === 0 ? (
        <Empty className="flex-none border">
          <EmptyHeader>
            <EmptyTitle>No application yet</EmptyTitle>
            <EmptyDescription>Add one you made yourself, or read the tracker to bring in earlier ones.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : null}
      {rows.length > 0 ? (
        <div className="overflow-x-auto rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Company</TableHead>
                <TableHead>Role</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Applied by</TableHead>
                <TableHead className="pr-4 text-right">Follow up</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((a) => (
                <TableRow key={a.id} className="cursor-pointer" onClick={() => setOpenId(a.id)}>
                  <TableCell className="pl-4 font-medium">
                    <button type="button" className="text-left focus-visible:outline-2 focus-visible:outline-ring" onClick={() => setOpenId(a.id)}>{a.company}</button>
                  </TableCell>
                  <TableCell className="max-w-72 truncate text-muted-foreground">{a.role}</TableCell>
                  <TableCell>{label(a.status)}</TableCell>
                  <TableCell className="text-muted-foreground">{a.channel === "autopilot" ? "Otium" : "You"}</TableCell>
                  <TableCell className={`pr-4 text-right font-mono text-xs ${a.followUp && a.followUp <= today() ? "font-semibold text-foreground" : "text-muted-foreground"}`}>
                    {a.followUp ? `${a.followUp}${a.followUp <= today() ? " (due)" : ""}` : ""}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}
      <Sheet open={open !== null} onOpenChange={(o) => !o && setOpenId(null)}>
        <SheetContent className="w-full gap-0 sm:max-w-lg">
          {open ? (
            <>
              <SheetHeader>
                <SheetTitle>{open.company}</SheetTitle>
                <SheetDescription>{open.role}</SheetDescription>
              </SheetHeader>
              <EditForm key={open.id} application={open} busy={busy} onSave={(changes) => void run(() => core.update(open.id, changes), "Saved")} notice={notice} />
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  )
}

function EditForm({ application, busy, onSave, notice }: { application: Application; busy: boolean; onSave: (changes: Parameters<typeof core.update>[1]) => void; notice: Notice }) {
  const [status, setStatus] = useState(application.status)
  const [contacts, setContacts] = useState(application.contacts)
  const [notes, setNotes] = useState(application.notes)
  const [followUp, setFollowUp] = useState(application.followUp ?? "")
  // Only what was changed here is sent, so a change made meanwhile elsewhere is not undone.
  const changes = {
    ...(status !== application.status ? { status } : {}),
    ...(contacts !== application.contacts ? { contacts } : {}),
    ...(notes !== application.notes ? { notes } : {}),
    ...(followUp !== (application.followUp ?? "") ? { follow_up: followUp } : {}),
  }
  return (
    <form
      className="flex flex-col gap-4 overflow-y-auto px-4 pb-6"
      onSubmit={(e) => {
        e.preventDefault()
        onSave(changes)
      }}
    >
      {application.url ? (
        <a href={application.url} target="_blank" rel="noopener" className="inline-flex items-center gap-1.5 self-start text-sm underline">
          <ExternalLinkIcon aria-hidden className="size-3.5" />
          Open the posting
        </a>
      ) : null}
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="status">Status</FieldLabel>
          <Select value={status} onValueChange={(v) => v && setStatus(v)}>
            <SelectTrigger id="status">
              <SelectValue>{label(status)}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {STATUSES.map((s) => (
                <SelectItem key={s} value={s}>{label(s)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field>
          <FieldLabel htmlFor="follow-up">Follow up on</FieldLabel>
          <Input id="follow-up" type="date" value={followUp} onChange={(e) => setFollowUp(e.target.value)} />
        </Field>
        <Field>
          <FieldLabel htmlFor="contacts">Contacts</FieldLabel>
          <Textarea id="contacts" maxLength={2000} value={contacts} onChange={(e) => setContacts(e.target.value)} />
        </Field>
        <Field>
          <FieldLabel htmlFor="notes">Notes</FieldLabel>
          <Textarea id="notes" maxLength={5000} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
      </FieldGroup>
      <NoticeAlert notice={notice?.tone === "error" ? notice : null} />
      <Button type="submit" className="self-start" disabled={busy || Object.keys(changes).length === 0}>
        {busy ? <Spinner data-icon="inline-start" /> : null}
        Save
      </Button>
    </form>
  )
}

function AddForm({ busy, onAdd }: { busy: boolean; onAdd: (a: { company: string; role: string; url: string }) => Promise<void> }) {
  const [company, setCompany] = useState("")
  const [role, setRole] = useState("")
  const [url, setUrl] = useState("")
  return (
    <form
      className="flex max-w-xl flex-col gap-4 rounded-lg border p-4"
      onSubmit={(e) => {
        e.preventDefault()
        void onAdd({ company, role, url })
      }}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="company">Company</FieldLabel>
          <Input id="company" required maxLength={200} value={company} onChange={(e) => setCompany(e.target.value)} />
        </Field>
        <Field>
          <FieldLabel htmlFor="role">Role</FieldLabel>
          <Input id="role" required maxLength={200} value={role} onChange={(e) => setRole(e.target.value)} />
        </Field>
        <Field>
          <FieldLabel htmlFor="url">Posting address (optional)</FieldLabel>
          <Input id="url" type="url" maxLength={2000} value={url} onChange={(e) => setUrl(e.target.value)} />
        </Field>
      </FieldGroup>
      <Button type="submit" className="self-start" disabled={busy || !company.trim() || !role.trim()}>Add</Button>
    </form>
  )
}
