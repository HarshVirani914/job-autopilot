// The morning review's views (#25): run summary, provisional text, queued jobs, answers,
// vault and tracker history. Each loads its own data from the review server and acts
// through it; nothing here ever holds a secret.

import { useCallback, useEffect, useState, type ReactNode } from "react"
import {
  BookOpenTextIcon,
  CheckIcon,
  CircleCheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  FileTextIcon,
  HistoryIcon,
  KeyRoundIcon,
  ListChecksIcon,
  MessageSquareTextIcon,
  OctagonXIcon,
  PencilIcon,
  ScrollTextIcon,
  SkipForwardIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react"

import {
  documentUrl,
  morning,
  type AnswersView,
  type DocumentsView,
  type HistoryView,
  type ProvisionalItem,
  type QueuedJob,
  type SummaryJob,
  type SummaryView,
  type VaultView,
} from "@/api"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button, buttonVariants } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Separator } from "@/components/ui/separator"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Textarea } from "@/components/ui/textarea"

type Notice = { tone: "info" | "error"; title: string; text: string } | null

/** Loads `fn` once and on reload(); keeps the last data while reloading. */
function useLoad<T>(fn: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const reload = useCallback(async () => {
    try {
      setData(await fn())
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [fn])
  useEffect(() => {
    void reload()
  }, [reload])
  return { data, error, reload }
}

/** Runs one action at a time, with its outcome as a notice. */
function useAction(reload: () => Promise<void>) {
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  const run = async (key: string, fn: () => Promise<Notice>) => {
    setBusy(key)
    try {
      setNotice(await fn())
    } catch (e) {
      setNotice({ tone: "error", title: "That did not work", text: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(null)
      await reload()
    }
  }
  return { busy, notice, run }
}

function NoticeAlert({ notice }: { notice: Notice }) {
  if (!notice) return null
  return (
    <Alert variant={notice.tone === "error" ? "destructive" : "default"}>
      {notice.tone === "error" ? <OctagonXIcon /> : <CircleCheckIcon />}
      <AlertTitle>{notice.title}</AlertTitle>
      <AlertDescription>{notice.text}</AlertDescription>
    </Alert>
  )
}

function LoadState({ error, loading }: { error: string | null; loading: boolean }) {
  if (error)
    return (
      <Alert variant="destructive">
        <OctagonXIcon />
        <AlertTitle>Could not load this view</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    )
  if (loading)
    return (
      <div className="flex flex-col gap-4" aria-busy>
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
    )
  return null
}

function Nothing({ icon: Icon, title, text }: { icon: LucideIcon; title: string; text: string }) {
  return (
    <Empty className="flex-none border">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Icon />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{text}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}

function Section({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="flex items-center gap-2 text-sm font-medium">
        {title}
        {count !== undefined ? <Badge variant="outline">{count}</Badge> : null}
      </h2>
      {children}
    </section>
  )
}

const name = (j: { company: string | null; title: string | null; id: string }) => [j.company, j.title].filter(Boolean).join(", ") || j.id

const when = (iso: string | null) => {
  if (!iso) return ""
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
}

function ExternalLink({ href }: { href: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="flex min-w-0 items-center gap-1 text-muted-foreground hover:text-foreground">
      <ExternalLinkIcon className="size-3.5 shrink-0" aria-hidden />
      <span className="truncate">{href}</span>
    </a>
  )
}

// ---- run summary ----

export function SummaryPage() {
  const [run, setRun] = useState<string | undefined>(undefined)
  const load = useCallback(() => morning.summary(run), [run])
  const { data, error } = useLoad<SummaryView>(load)
  const s = data?.summary ?? null
  return (
    <div className="flex flex-col gap-6">
      {data && data.runs.length > 1 ? (
        <div className="flex flex-wrap gap-1" role="group" aria-label="Runs">
          {data.runs.slice(0, 7).map((r) => (
            <Button key={r.id} size="sm" variant={s?.run.id === r.id ? "secondary" : "ghost"} onClick={() => setRun(r.id)}>
              {when(r.startedAt)}
              {r.dryRun ? <Badge variant="outline">dry</Badge> : null}
            </Button>
          ))}
        </div>
      ) : null}
      <LoadState error={error} loading={data === null} />
      {data && !s ? <Nothing icon={ScrollTextIcon} title="No run yet" text="The summary of each night appears here once a run has started." /> : null}
      {s ? (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label="Submitted" value={s.submitted.length} />
            <Stat label="Queued for you" value={s.queued.length} />
            <Stat label="Needs you" value={s.flagged.length} />
            <Stat label="Errors" value={s.errors.length} />
          </div>
          <p className="text-sm text-muted-foreground">
            {s.run.dryRun ? "Dry run" : "Run"} {s.run.status} in phase {s.run.phase}
            {s.run.stopReason ? `: ${s.run.stopReason}` : ""}. Started {when(s.run.startedAt)}, {s.minutes} minutes,{" "}
            {s.usage.totalTokens.toLocaleString()} tokens in {s.usage.calls} model calls.
          </p>
          <Section title="Submitted" count={s.submitted.length}>
            <JobList
              jobs={s.submitted}
              empty="Nothing was submitted."
              detail={(j) => (
                <>
                  {j.url ? <ExternalLink href={j.url} /> : null}
                  <span className="text-muted-foreground">Proof: {j.proof.folder ?? "deleted after the confirmation email"}</span>
                </>
              )}
            />
          </Section>
          <Section title="Queued for you" count={s.queued.length}>
            <JobList jobs={s.queued} empty="Nothing was queued." detail={(j) => <span>{j.reason}</span>} />
          </Section>
          <Section title="Needs you" count={s.flagged.length}>
            <JobList
              jobs={s.flagged}
              empty="Nothing was flagged."
              detail={(j) => (
                <span>
                  {[j.kind, j.detail].filter(Boolean).join(": ")}
                  {j.questions.length ? ` (${j.questions.join("; ")})` : ""}
                </span>
              )}
            />
          </Section>
          <Section title="Errors" count={s.errors.length}>
            <JobList jobs={s.errors} empty="No errors." detail={(j) => <span>{j.error}</span>} />
          </Section>
          {s.mismatches.length > 0 ? (
            <Section title="Form values that differ from their source" count={s.mismatches.length}>
              <JobList
                jobs={s.mismatches}
                empty=""
                detail={(m) => (
                  <span>
                    {m.field}: wrote "{m.value}", {m.source} {m.ref} says "{m.resolved ?? ""}"
                  </span>
                )}
              />
            </Section>
          ) : null}
        </>
      ) : null}
    </div>
  )
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <Card size="sm">
      <CardHeader>
        <CardDescription>{label}</CardDescription>
        <CardTitle className="text-2xl tabular-nums">{value}</CardTitle>
      </CardHeader>
    </Card>
  )
}

function JobList<T extends SummaryJob>({ jobs, empty, detail }: { jobs: T[]; empty: string; detail: (j: T) => ReactNode }) {
  if (jobs.length === 0) return <p className="text-sm text-muted-foreground">{empty}</p>
  return (
    <ul className="flex flex-col divide-y rounded-lg border">
      {jobs.map((j, i) => (
        <li key={`${j.id}-${i}`} className="flex min-w-0 flex-col gap-1 p-3 text-sm">
          <span className="font-medium">{name(j)}</span>
          {detail(j)}
        </li>
      ))}
    </ul>
  )
}

// ---- documents (#106) ----

const STATE_LABEL: Record<string, string> = {
  selected: "waiting to be drafted",
  drafting: "drafting",
  drafted: "drafted",
  released: "ready to apply",
  queued: "queued for you",
  applying: "applying",
  "needs-you": "needs you",
  submitted: "submitted",
  failed: "failed",
  skipped: "skipped",
}

/** Read only: each drafted job of a run with the PDFs tailoring wrote, to open and look over. */
export function DocumentsPage() {
  const [run, setRun] = useState<string | undefined>(undefined)
  const load = useCallback(() => morning.documents(run), [run])
  const { data, error } = useLoad<DocumentsView>(load)
  const runId = data?.runId ?? null
  return (
    <div className="flex flex-col gap-6">
      {data && data.runs.length > 1 ? (
        <div className="flex flex-wrap gap-1" role="group" aria-label="Runs">
          {data.runs.slice(0, 7).map((r) => (
            <Button key={r.id} size="sm" variant={runId === r.id ? "secondary" : "ghost"} onClick={() => setRun(r.id)}>
              {when(r.startedAt)}
              {r.dryRun ? <Badge variant="outline">dry</Badge> : null}
              {r.applyOnly ? <Badge variant="outline">apply now</Badge> : null}
            </Button>
          ))}
        </div>
      ) : null}
      <LoadState error={error} loading={data === null} />
      {data && data.items.length === 0 ? (
        <Nothing icon={FileTextIcon} title="No documents yet" text="Each job's CV and cover letter show here once tailoring has drafted them." />
      ) : null}
      {data && runId && data.items.length > 0 ? (
        <ul className="flex flex-col divide-y rounded-lg border">
          {data.items.map((item) => (
            <li key={item.id} className="flex min-w-0 flex-col gap-2 p-3 text-sm sm:flex-row sm:items-start sm:justify-between">
              <div className="flex min-w-0 flex-col gap-1">
                <span className="font-medium">{name(item)}</span>
                <span className="flex flex-wrap items-center gap-2 text-muted-foreground">
                  <Badge variant={item.state === "failed" ? "destructive" : "secondary"}>{STATE_LABEL[item.state] ?? item.state}</Badge>
                  {item.score !== null ? <span>score {item.score.toFixed(2)}</span> : null}
                  {item.folder ? <span className="truncate font-mono text-xs">applications/{item.folder}</span> : <span>folder not found</span>}
                </span>
                {item.reason && item.state === "failed" ? <span className="text-muted-foreground">{item.reason}</span> : null}
              </div>
              <div className="flex shrink-0 flex-wrap gap-2">
                {item.files.length === 0 ? <span className="text-muted-foreground">No PDF yet</span> : null}
                {item.files.map((f) => (
                  <a
                    key={f.name}
                    className={buttonVariants({ variant: "outline", size: "sm" })}
                    href={documentUrl(runId, item.id, f.name)}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={`${f.name}, ${Math.round(f.bytes / 1024)} KB, ${when(f.modifiedAt)}`}
                  >
                    <FileTextIcon />
                    {f.label}
                  </a>
                ))}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

// ---- provisional text ----

export function ProvisionalPage() {
  const { data, error, reload } = useLoad(morning.provisional)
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
              await morning.decideProvisional(item.id, { action, ...edits })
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
        <CardDescription>{[item.kind, item.story, item.forApp ? `for ${item.forApp}` : null].filter(Boolean).join(" · ")}</CardDescription>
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
        {item.reasons.length > 0 ? <p className="text-muted-foreground">Held because: {item.reasons.join("; ")}</p> : null}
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

// ---- queued jobs ----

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
              Approve for tonight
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

// ---- answers ----

export function AnswersPage() {
  const { data, error, reload } = useLoad<AnswersView>(morning.answers)
  const { busy, notice, run } = useAction(reload)
  return (
    <div className="flex flex-col gap-6">
      <NoticeAlert notice={notice} />
      <LoadState error={error} loading={data === null} />
      {data?.error ? (
        <Alert variant="destructive">
          <OctagonXIcon />
          <AlertTitle>answers.yml cannot be read</AlertTitle>
          <AlertDescription>{data.error}</AlertDescription>
        </Alert>
      ) : null}
      {data && data.pending.length === 0 ? (
        <Nothing icon={MessageSquareTextIcon} title="No open questions" text="Screening questions a flagged job asked and answers.yml does not answer appear here, to answer once." />
      ) : null}
      {data?.pending.map((p) => (
        <AnswerCard
          key={p.question}
          question={p.question}
          jobs={p.jobs.map((j) => name(j)).join("; ")}
          entries={data.entries.map((e) => e.id)}
          busy={busy === `answer:${p.question}`}
          disabled={busy !== null}
          onSave={(answer, id) =>
            void run(`answer:${p.question}`, async () => {
              const res = await morning.saveAnswer({ question: p.question, answer, ...(id ? { id } : {}) })
              return {
                tone: "info",
                title: "Saved to answers.yml",
                text: res.created ? `New entry ${res.id}. The next lookup uses it.` : `Added as a wording of ${res.id}.`,
              }
            })
          }
        />
      ))}
      {data ? (
        <p className="text-sm text-muted-foreground">
          {data.entries.length} approved answers in {data.path}.
        </p>
      ) : null}
    </div>
  )
}

function AnswerCard(props: {
  question: string
  jobs: string
  entries: string[]
  busy: boolean
  disabled: boolean
  onSave: (answer: string, id: string) => void
}) {
  const [answer, setAnswer] = useState("")
  const [id, setId] = useState("")
  const known = id.trim() !== "" && props.entries.includes(id.trim())
  return (
    <Card>
      <CardHeader>
        <CardTitle>{props.question}</CardTitle>
        <CardDescription>Asked by {props.jobs}</CardDescription>
      </CardHeader>
      <CardContent>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor={`a-${props.question}`}>Your answer</FieldLabel>
            <Textarea id={`a-${props.question}`} value={answer} onChange={(e) => setAnswer(e.target.value)} disabled={known} />
          </Field>
          <Field>
            <FieldLabel htmlFor={`id-${props.question}`}>Entry id (optional)</FieldLabel>
            <Input id={`id-${props.question}`} value={id} onChange={(e) => setId(e.target.value)} list="answer-ids" />
            <FieldDescription>
              {known ? "Saved as another wording of this entry, with its answer." : "Leave empty for a new entry named after the question."}
            </FieldDescription>
            <datalist id="answer-ids">
              {props.entries.map((e) => (
                <option key={e} value={e} />
              ))}
            </datalist>
          </Field>
        </FieldGroup>
      </CardContent>
      <CardFooter className="justify-end">
        <Button disabled={props.disabled || (!known && answer.trim() === "")} onClick={() => props.onSave(answer, id.trim())}>
          {props.busy ? <Spinner data-icon="inline-start" /> : <CheckIcon data-icon="inline-start" />}
          Save to answers.yml
        </Button>
      </CardFooter>
    </Card>
  )
}

// ---- vault ----

export function VaultPage() {
  const { data, error } = useLoad<VaultView>(morning.vault)
  const [copied, setCopied] = useState(false)
  return (
    <div className="flex flex-col gap-4">
      <LoadState error={error} loading={data === null} />
      {data ? (
        <Card>
          <CardHeader>
            <CardTitle>Open the vault on your Mac</CardTitle>
            <CardDescription>{data.note}</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 text-sm">
            <div className="flex items-center gap-2 rounded-md border bg-muted px-3 py-2">
              <code className="min-w-0 flex-1 truncate font-mono">{data.command}</code>
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  void navigator.clipboard.writeText(data.command).then(() => {
                    setCopied(true)
                    window.setTimeout(() => setCopied(false), 1500)
                  })
                }
              >
                {copied ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
                {copied ? "Copied" : "Copy"}
              </Button>
            </div>
            <p className="text-muted-foreground">Run it in a terminal in the job-autopilot folder. The file: {data.location}.</p>
          </CardContent>
        </Card>
      ) : null}
    </div>
  )
}

// ---- tracker history ----

const REPLY_LABELS: Record<string, string> = {
  "interview-invite": "Interview invite",
  rejection: "Rejection",
  confirmation: "Confirmation",
  other: "Other",
}

export function HistoryPage() {
  const { data, error } = useLoad<HistoryView>(morning.history)
  const invites = data?.replies.filter((r) => r.class === "interview-invite") ?? []
  return (
    <div className="flex flex-col gap-6">
      <LoadState error={error} loading={data === null} />
      {invites.length > 0 ? (
        <Alert>
          <CircleCheckIcon />
          <AlertTitle>
            {invites.length === 1 ? "An interview invite" : `${invites.length} interview invites`}
          </AlertTitle>
          <AlertDescription>{invites.map((r) => `${r.company ?? r.from}${r.role ? `, ${r.role}` : ""} (${when(r.receivedAt)})`).join("; ")}</AlertDescription>
        </Alert>
      ) : null}
      {data ? (
        <>
          <Section title="Tracker" count={data.tracker.length}>
            {data.trackerError ? <p className="text-sm text-muted-foreground">{data.trackerError}</p> : null}
            {data.tracker.length === 0 && !data.trackerError ? (
              <Nothing icon={HistoryIcon} title="No applications yet" text="Rows of your tracker appear here." />
            ) : null}
            {data.tracker.length > 0 ? (
              <div className="rounded-lg border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Company</TableHead>
                      <TableHead>Role</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Channel</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {[...data.tracker].reverse().map((r, i) => (
                      <TableRow key={`${r["folder"] ?? ""}-${i}`}>
                        <TableCell>{r["company"]}</TableCell>
                        <TableCell className="max-w-64 truncate">{r["role"]}</TableCell>
                        <TableCell>
                          <Badge variant={r["status"] === "Interviewing" || r["status"] === "Offer" ? "default" : "outline"}>{r["status"]}</Badge>
                        </TableCell>
                        <TableCell className="text-muted-foreground">{r["channel"]}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : null}
          </Section>
          <Separator />
          <Section title="Employer replies" count={data.replies.length}>
            {data.replies.length === 0 ? <p className="text-sm text-muted-foreground">No replies read yet.</p> : null}
            <ul className="flex flex-col divide-y rounded-lg border empty:hidden">
              {data.replies.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                  <span className="min-w-0 truncate">
                    <span className="font-medium">{r.company ?? r.from}</span>
                    {r.role ? <span className="text-muted-foreground">, {r.role}</span> : null}
                  </span>
                  <span className="flex items-center gap-2">
                    {r.needsReview ? <Badge variant="outline">Check</Badge> : null}
                    <Badge variant={r.class === "interview-invite" ? "default" : "secondary"}>{REPLY_LABELS[r.class] ?? r.class}</Badge>
                    <span className="text-muted-foreground">{when(r.receivedAt)}</span>
                  </span>
                </li>
              ))}
            </ul>
          </Section>
          {data.provisional.length > 0 ? (
            <Section title="Provisional decisions" count={data.provisional.length}>
              <ul className="flex flex-col divide-y rounded-lg border">
                {data.provisional.map((d, i) => (
                  <li key={`${d.itemId}-${i}`} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
                    <span className="font-mono">{d.itemId}</span>
                    <span className="text-muted-foreground">
                      {d.ok ? (d.decision === "approve" ? (d.edited ? "approved, edited" : "approved") : "rejected") : `${d.decision} failed`} · {when(d.at)}
                    </span>
                  </li>
                ))}
              </ul>
            </Section>
          ) : null}
        </>
      ) : null}
    </div>
  )
}

export const MORNING_ICONS = {
  summary: ScrollTextIcon,
  provisional: BookOpenTextIcon,
  queued: ListChecksIcon,
  answers: MessageSquareTextIcon,
  vault: KeyRoundIcon,
  history: HistoryIcon,
} as const
