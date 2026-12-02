// Applications: the tracker view of the ledger. Every application, made by the user or by
// Otium, searched and filtered, with those that are due marked; open a row to record what
// happened since, the contacts, notes, follow-up date and deadline. Everything can be exported.

import { useState } from "react"
import { DownloadIcon, PlusIcon, RefreshCwIcon } from "lucide-react"

import { core, type Application } from "@/core/api"
import { PostingLink } from "@/core/posting-link"
import { Replies } from "@/core/replies"
import { NoticeAlert, PageHeader, errorText, type Notice } from "@/components/frame"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Textarea } from "@/components/ui/textarea"
import { usePoll } from "@/lib/use-poll"

const STATUSES = ["Applied", "Replied", "Interviewing", "Offer", "Rejected", "Ghosted", "Withdrawn"]
const label = (status: string) => (status === "Interviewing" ? "Interview" : status)
const ALL = "all"

const isDue = (a: Application) => (a.due?.length ?? 0) > 0

/** The dates kept on an application, and why it is due; the service decides what is due. */
function dates(a: Application): string {
  const due = new Set(a.due)
  return [
    a.deadline ? `Deadline ${a.deadline}${due.has("deadline") ? " (due)" : ""}` : "",
    a.followUp ? `Follow up ${a.followUp}${due.has("follow_up") ? " (due)" : ""}` : "",
    due.has("no_reply") ? "No reply, follow up" : "",
  ].filter(Boolean).join("\n")
}

export function ApplicationsPage() {
  const list = usePoll(core.applications, 10000)
  const [openId, setOpenId] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [search, setSearch] = useState("")
  const [status, setStatus] = useState(ALL)
  const [by, setBy] = useState(ALL)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice>(null)
  const rows = list.data?.applications ?? []
  const open = rows.find((a) => a.id === openId) ?? null
  const words = search.trim().toLowerCase()
  const shown = rows.filter(
    (a) =>
      (words === "" || `${a.company} ${a.role} ${a.notes} ${a.contacts}`.toLowerCase().includes(words)) &&
      (status === ALL || (status === "due" ? isDue(a) : a.status === status)) &&
      (by === ALL || a.channel === by),
  )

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
          <Button variant="outline" disabled={busy} aria-expanded={exporting} onClick={() => setExporting((e) => !e)}>
            <DownloadIcon data-icon="inline-start" />
            Export
          </Button>
          <Button disabled={busy} aria-expanded={adding} onClick={() => setAdding((a) => !a)}>
            <PlusIcon data-icon="inline-start" />
            Add application
          </Button>
        </div>
      </div>
      <NoticeAlert notice={notice ?? (list.error ? { tone: "error", title: "Could not load the applications", text: list.error } : null)} />
      {exporting ? <ExportForm busy={busy} onExport={async (folder) => { if (await run(() => core.exportData(folder), `Exported to ${folder}`)) setExporting(false) }} /> : null}
      {adding ? <AddForm busy={busy} onAdd={async (a) => { if (await run(() => core.add(a), "Added")) setAdding(false) }} /> : null}
      <Replies onChanged={list.refresh} />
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
        <div className="flex flex-wrap items-center gap-3">
          <Input type="search" aria-label="Search the applications" placeholder="Search company, role, notes" className="max-w-xs" value={search} onChange={(e) => setSearch(e.target.value)} />
          <Select value={status} onValueChange={(v) => v && setStatus(v)}>
            <SelectTrigger aria-label="Filter by status">
              <SelectValue>{status === ALL ? "Every status" : status === "due" ? "Due now" : label(status)}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>Every status</SelectItem>
              <SelectItem value="due">Due now ({rows.filter(isDue).length})</SelectItem>
              {[...new Set([...STATUSES, ...rows.map((a) => a.status)])].map((s) => (
                <SelectItem key={s} value={s}>{label(s)} ({rows.filter((a) => a.status === s).length})</SelectItem>
              ))}
            </SelectContent>
          </Select>
          <ToggleGroup variant="outline" value={[by]} onValueChange={(v: string[]) => v[0] && setBy(v[0])} aria-label="Who applied">
            <ToggleGroupItem value={ALL}>Everyone</ToggleGroupItem>
            <ToggleGroupItem value="autopilot">Otium</ToggleGroupItem>
            <ToggleGroupItem value="manual">You</ToggleGroupItem>
          </ToggleGroup>
          <span className="text-sm text-muted-foreground" role="status">{shown.length} of {rows.length}</span>
        </div>
      ) : null}
      {rows.length > 0 && shown.length === 0 ? <p className="text-sm text-muted-foreground">No application matches these filters.</p> : null}
      {shown.length > 0 ? (
        <div className="overflow-x-auto rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Company</TableHead>
                <TableHead>Role</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Applied by</TableHead>
                <TableHead className="pr-4 text-right">Dates</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((a) => (
                <TableRow key={a.id} className="cursor-pointer" onClick={() => setOpenId(a.id)}>
                  <TableCell className="pl-4 font-medium">
                    <button type="button" className="text-left focus-visible:outline-2 focus-visible:outline-ring" onClick={() => setOpenId(a.id)}>{a.company}</button>
                  </TableCell>
                  <TableCell className="max-w-72 truncate text-muted-foreground">{a.role}</TableCell>
                  <TableCell>{label(a.status)}</TableCell>
                  <TableCell className="text-muted-foreground">{a.channel === "autopilot" ? "Otium" : "You"}</TableCell>
                  <TableCell className={`whitespace-pre-line pr-4 text-right font-mono text-xs ${isDue(a) ? "font-semibold text-warning" : "text-muted-foreground"}`}>
                    {dates(a)}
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
  const [deadline, setDeadline] = useState(application.deadline ?? "")
  // Only what was changed here is sent, so a change made meanwhile elsewhere is not undone.
  const changes = {
    ...(status !== application.status ? { status } : {}),
    ...(contacts !== application.contacts ? { contacts } : {}),
    ...(notes !== application.notes ? { notes } : {}),
    ...(followUp !== (application.followUp ?? "") ? { follow_up: followUp } : {}),
    ...(deadline !== (application.deadline ?? "") ? { deadline } : {}),
  }
  return (
    <form
      className="flex flex-col gap-4 overflow-y-auto px-4 pb-6"
      onSubmit={(e) => {
        e.preventDefault()
        onSave(changes)
      }}
    >
      <PostingLink url={application.url} className="text-sm" />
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
          <FieldLabel htmlFor="deadline">Deadline</FieldLabel>
          <Input id="deadline" type="date" value={deadline} onChange={(e) => setDeadline(e.target.value)} />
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

function ExportForm({ busy, onExport }: { busy: boolean; onExport: (folder: string) => Promise<void> }) {
  const [folder, setFolder] = useState("")
  return (
    <form
      className="flex max-w-xl flex-col gap-3 rounded-lg border p-4"
      onSubmit={(e) => {
        e.preventDefault()
        void onExport(folder.trim())
      }}
    >
      <Field>
        <FieldLabel htmlFor="folder">Folder to export into (a new or empty one, given from the root)</FieldLabel>
        <Input id="folder" required placeholder="/Users/you/otium-export" value={folder} onChange={(e) => setFolder(e.target.value)} />
      </Field>
      <Button type="submit" className="self-start" disabled={busy || !folder.trim()}>Write the files</Button>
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
