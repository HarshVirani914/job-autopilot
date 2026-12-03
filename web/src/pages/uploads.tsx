// Documents: the PDFs sent with applications and the rules saying which go with which job, as
// the new core keeps them. Owns the page; the commands check every file and rule.

import { useRef, useState } from "react"
import { ArrowDownIcon, ArrowUpIcon, DownloadIcon, ExternalLinkIcon, PencilIcon, PlusIcon, Trash2Icon, UploadIcon } from "lucide-react"

import { Choice } from "@/components/choice"
import { Confirm } from "@/components/confirm"
import { NoticeAlert, PageHeader, clock, errorText, type Notice } from "@/components/frame"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { core, type DocumentList, type DocumentRule, type PerLanguage } from "@/core/api"
import { RuleForm } from "@/core/document-rule"
import { usePoll } from "@/lib/use-poll"

const words = (value: PerLanguage) => (typeof value === "string" ? value : Object.entries(value).map(([l, v]) => `${v} (${l})`).join(", "))

const conditions = (r: DocumentRule) => [r.roleTypes ? r.roleTypes.join(", ") : "", r.coverLetter ? "with a cover letter" : ""].filter(Boolean).join("; ") || "every job"

const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`)

/** The file's bytes as base64, which is how a command takes them. */
const encoded = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "")
    reader.onerror = () => reject(new Error(`Could not read ${file.name}.`))
    reader.readAsDataURL(file)
  })

export function UploadsPage() {
  const list = usePoll(core.documents, 10000)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice>(null)
  /** The rule being edited: an id, "" for a new one, null for none. */
  const [editing, setEditing] = useState<string | null>(null)
  const data = list.data

  const act = async (work: () => Promise<string | void>): Promise<boolean> => {
    setBusy(true)
    setNotice(null)
    try {
      const said = await work()
      if (said) setNotice({ tone: "info", title: "Done", text: said })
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
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title="Documents">The PDFs that go with your applications and the rules saying which go with which job. Only you change them, and every earlier version is kept.</PageHeader>
        <div className="flex flex-wrap gap-2">
          {data && !data.imported ? (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  const { added, skipped } = await core.importDocuments()
                  return `${added.length} documents taken in.${skipped.length ? ` Left out: ${skipped.map((s) => s.why).join(" ")}` : ""}`
                })
              }
            >
              <DownloadIcon data-icon="inline-start" />
              Import documents.yml
            </Button>
          ) : null}
          {data?.imported ? (
            <Confirm
              title="Write the rules and documents over your files?"
              about="Each file that is replaced is kept beside it."
              confirm="Export"
              onConfirm={() =>
                void act(async () => {
                  const { folder, written } = await core.exportDocuments()
                  return `${written.length} files written into ${folder}.`
                })
              }
            >
              <Button variant="outline" disabled={busy}>
                <UploadIcon data-icon="inline-start" />
                Export to my files
              </Button>
            </Confirm>
          ) : null}
          <Picker label="Upload a PDF" busy={busy} onPick={(f) => void act(async () => `${(await core.uploadDocument(f.name, await encoded(f))).file} is kept.`)} />
        </div>
      </div>
      <NoticeAlert notice={notice ?? (list.error ? { tone: "error", title: "Could not load your documents", text: list.error } : null)} />
      {!data && !list.error ? <Skeleton className="h-96" /> : null}
      {data && data.missing.length > 0 ? (
        <Alert variant="destructive">
          <AlertTitle>No run starts until every rule has its document</AlertTitle>
          <AlertDescription>{data.missing.map((m) => `${m.rule} needs ${m.file}`).join("; ")}</AlertDescription>
        </Alert>
      ) : null}
      {data ? <Files data={data} busy={busy} act={act} /> : null}
      {data ? (
        <section className="flex min-w-0 flex-col gap-3" aria-label="Rules">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-medium">Rules</h2>
            <Button variant="outline" size="sm" disabled={busy || editing === ""} onClick={() => setEditing("")}>
              <PlusIcon data-icon="inline-start" />
              New rule
            </Button>
          </div>
          {editing !== null ? (
            <RuleForm
              key={editing}
              rule={data.rules.find((r) => r.id === editing) ?? null}
              files={data.files.map((f) => f.file)}
              busy={busy}
              onCancel={() => setEditing(null)}
              onSave={(input) => void act(async () => void (await core.setRule(input))).then((ok) => ok && setEditing(null))}
            />
          ) : null}
          {data.rules.length === 0 ? (
            <p className="text-sm text-muted-foreground">{data.imported ? "No rule yet." : "Until you import, runs follow documents.yml and the documents folder."}</p>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">Rule</TableHead>
                    <TableHead>File</TableHead>
                    <TableHead>Employer sees</TableHead>
                    <TableHead>Goes with</TableHead>
                    <TableHead className="pr-4"><span className="sr-only">Actions</span></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.rules.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="pl-4 font-medium">{r.id}</TableCell>
                      <TableCell className="max-w-56 break-all whitespace-normal">{words(r.file)}{r.from === "application" ? <span className="block text-xs text-muted-foreground">built for each job</span> : null}</TableCell>
                      <TableCell className="max-w-56 break-all whitespace-normal">{words(r.name)}</TableCell>
                      <TableCell className="whitespace-normal text-muted-foreground">{conditions(r)}</TableCell>
                      <TableCell className="pr-4 text-right whitespace-nowrap">
                        <Button size="icon-sm" variant="ghost" aria-label={`Edit rule ${r.id}`} disabled={busy} onClick={() => setEditing(r.id)}>
                          <PencilIcon />
                        </Button>
                        <Confirm title={`Remove the rule ${r.id}?`} about="The document it names is kept." confirm="Remove" onConfirm={() => void act(async () => void (await core.removeRule(r.id)))}>
                          <Button size="icon-sm" variant="ghost" aria-label={`Remove rule ${r.id}`} disabled={busy}>
                            <Trash2Icon />
                          </Button>
                        </Confirm>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          {data.attachments ? <Order attachments={data.attachments} busy={busy} act={act} /> : null}
        </section>
      ) : null}
    </div>
  )
}

type Act = (work: () => Promise<string | void>) => Promise<boolean>

/** A button that asks the browser for one PDF: the only way a page may be handed a file. */
function Picker({ label, busy, onPick, quiet }: { label: string; busy: boolean; onPick: (file: File) => void; quiet?: boolean }) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <Button variant={quiet ? "ghost" : "default"} size={quiet ? "sm" : "default"} disabled={busy} onClick={() => input.current?.click()}>
        {busy && !quiet ? <Spinner data-icon="inline-start" /> : <UploadIcon data-icon="inline-start" />}
        {label}
      </Button>
      <Input
        ref={input}
        type="file"
        accept="application/pdf"
        className="hidden"
        aria-hidden
        tabIndex={-1}
        onChange={(e) => {
          const file = e.target.files?.[0]
          if (file) onPick(file)
          e.target.value = ""
        }}
      />
    </>
  )
}

function Files({ data, busy, act }: { data: DocumentList; busy: boolean; act: Act }) {
  const open = (file: string, version: number) =>
    act(async () => {
      const { content } = await core.document(file, version)
      const bytes = Uint8Array.from(atob(content), (c) => c.charCodeAt(0))
      window.open(URL.createObjectURL(new Blob([bytes], { type: "application/pdf" })), "_blank", "noopener")
    })
  if (data.files.length === 0)
    return (
      <Empty className="flex-none border">
        <EmptyHeader>
          <EmptyTitle>No document kept yet</EmptyTitle>
          <EmptyDescription>{data.imported ? "Upload a PDF of at most 10 MB." : "Import what documents.yml names, or upload a PDF of at most 10 MB."}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Your documents">
      <h2 className="text-sm font-medium">Your documents</h2>
      <div className="overflow-x-auto rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="pl-4">File</TableHead>
              <TableHead>Version</TableHead>
              <TableHead className="pr-4"><span className="sr-only">Actions</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.files.map((f) => (
              <TableRow key={f.file}>
                <TableCell className="pl-4 whitespace-normal">
                  <span className="font-medium">{f.file}</span>
                  <span className="block text-xs text-muted-foreground">{f.pages === 1 ? "1 page" : `${f.pages} pages`}, {size(f.bytes)}</span>
                </TableCell>
                <TableCell>
                  <Versions file={f} busy={busy} act={act} />
                </TableCell>
                <TableCell className="pr-4 text-right whitespace-nowrap">
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => void open(f.file, f.version)}>
                    <ExternalLinkIcon data-icon="inline-start" />
                    Open
                  </Button>
                  <Picker quiet label="Replace" busy={busy} onPick={(picked) => void act(async () => `${f.file} is now version ${(await core.uploadDocument(f.file, await encoded(picked))).version}.`)} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </section>
  )
}

/** The version in use, with the earlier ones to take up again. */
function Versions({ file, busy, act }: { file: DocumentList["files"][number]; busy: boolean; act: Act }) {
  const [picked, setPicked] = useState<number | null>(null)
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Choice
        label={`Version of ${file.file}`}
        size="sm"
        className="w-52"
        disabled={busy || file.versions.length < 2}
        value={String(picked ?? file.version)}
        onChange={(v) => setPicked(Number(v) === file.version ? null : Number(v))}
        options={file.versions.map((v) => ({ value: String(v.version), label: `${v.version}${v.version === file.version ? " (in use)" : ""}, ${clock(v.at)}` }))}
      />
      {picked !== null ? (
        <Confirm title={`Take version ${picked} of ${file.file} into use?`} about="It becomes a new version. Nothing is removed." confirm="Restore" onConfirm={() => void act(async () => void (await core.restoreDocument(file.file, picked))).then(() => setPicked(null))}>
          <Button size="sm" variant="outline" disabled={busy}>Restore</Button>
        </Confirm>
      ) : null}
    </div>
  )
}

/** The merged PDF for a portal with one upload slot: its documents in order. */
function Order({ attachments, busy, act }: { attachments: NonNullable<DocumentList["attachments"]>; busy: boolean; act: Act }) {
  const move = (i: number, by: number) => {
    const order = [...attachments.order]
    const [id] = order.splice(i, 1)
    order.splice(i + by, 0, id!)
    void act(async () => void (await core.setAttachments(attachments.name, order)))
  }
  return (
    <div className="flex max-w-md flex-col gap-2">
      <h3 className="text-sm font-medium">Order in the merged PDF, {words(attachments.name)}</h3>
      <ol className="flex flex-col divide-y rounded-lg border">
        {attachments.order.map((id, i) => (
          <li key={id} className="flex items-center gap-2 py-1 pr-1 pl-3 text-sm">
            <span className="mr-auto">{id}</span>
            <Button size="icon-sm" variant="ghost" aria-label={`Move ${id} up`} disabled={busy || i === 0} onClick={() => move(i, -1)}>
              <ArrowUpIcon />
            </Button>
            <Button size="icon-sm" variant="ghost" aria-label={`Move ${id} down`} disabled={busy || i === attachments.order.length - 1} onClick={() => move(i, 1)}>
              <ArrowDownIcon />
            </Button>
          </li>
        ))}
      </ol>
    </div>
  )
}
