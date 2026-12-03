// One approved fact on the Profile and stories page: its text to edit, what a version changed
// and the earlier versions to look at or restore. Owns the unsaved draft; the commands check it.

import { useCallback, useEffect, useState } from "react"
import { RotateCcwIcon, SaveIcon } from "lucide-react"

import { Choice } from "@/components/choice"
import { Confirm } from "@/components/confirm"
import { NoticeAlert, clock, errorText, type Notice } from "@/components/frame"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { core, type FactDetail } from "@/core/api"
import { cn } from "@/lib/utils"

export function Fact({ path, onChanged }: { path: string; onChanged: () => Promise<void> }) {
  const [fact, setFact] = useState<FactDetail | null>(null)
  const [draft, setDraft] = useState("")
  const [note, setNote] = useState("")
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice>(null)

  const show = useCallback((next: FactDetail) => {
    setFact(next)
    setDraft(next.content)
    setNote("")
  }, [])
  const act = async (title: string, work: () => Promise<FactDetail>, done?: string) => {
    setBusy(true)
    setNotice(null)
    try {
      show(await work())
      if (done) setNotice({ tone: "info", title: done, text: "Runs from now on use this version. Your file is changed only when you export." })
      await onChanged()
    } catch (error) {
      // The draft stays, so a refused save loses nothing.
      setNotice({ tone: "error", title, text: errorText(error) })
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    core.fact(path).then(show, (error) => setNotice({ tone: "error", title: "Could not read it", text: errorText(error) }))
  }, [path, show])

  if (!fact) return notice ? <NoticeAlert notice={notice} /> : <Skeleton className="h-96 w-full" />
  const newest = fact.versions[0]!.version
  const old = fact.version !== newest
  const changed = fact.changes.filter((c) => c.kind !== "same").length

  return (
    <section className="flex min-w-0 flex-col gap-4" aria-label={path}>
      <NoticeAlert notice={notice} />
      <FieldGroup className="gap-3">
        <Field>
          <FieldLabel htmlFor="fact-version">Version</FieldLabel>
          <Choice
            id="fact-version"
            className="w-full max-w-md"
            disabled={busy}
            value={String(fact.version)}
            onChange={(v) => void act("Could not read that version", () => core.fact(path, Number(v)))}
            options={fact.versions.map((v) => ({ value: String(v.version), label: `${v.version}${v.version === newest ? " (in use)" : ""}, ${clock(v.at)}${v.note ? `: ${v.note}` : ""}` }))}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="fact-text">Text</FieldLabel>
          <Textarea id="fact-text" className="max-h-[32rem] min-h-72 font-mono text-xs" spellCheck={false} readOnly={old} value={draft} onChange={(e) => setDraft(e.target.value)} />
          {old ? <FieldDescription>An earlier version. Restore it to use it again, or pick the one in use to edit.</FieldDescription> : null}
        </Field>
        {old ? null : (
          <Field>
            <FieldLabel htmlFor="fact-note">What you changed (optional)</FieldLabel>
            <Input id="fact-note" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
        )}
      </FieldGroup>
      <div className="flex gap-2">
        {old ? (
          <Confirm title={`Restore version ${fact.version}?`} about="Its text becomes a new version, the one runs use. Nothing is removed." confirm="Restore" onConfirm={() => void act("Not restored", () => core.restoreFact(path, fact.version), "Restored")}>
            <Button disabled={busy}>
              <RotateCcwIcon data-icon="inline-start" />
              Restore this version
            </Button>
          </Confirm>
        ) : (
          <>
            <Button disabled={busy || draft === fact.content} onClick={() => void act("Not saved", () => core.saveFact(path, draft, fact.version, note.trim()), "Saved")}>
              {busy ? <Spinner data-icon="inline-start" /> : <SaveIcon data-icon="inline-start" />}
              Approve as a new version
            </Button>
            <Button variant="ghost" disabled={busy || draft === fact.content} onClick={() => setDraft(fact.content)}>Undo changes</Button>
          </>
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        <h2 className="text-sm font-medium">What version {fact.version} changed</h2>
        {fact.versions.at(-1)!.version === fact.version ? (
          <p className="text-sm text-muted-foreground">The first version; there is nothing before it.</p>
        ) : changed === 0 ? (
          <p className="text-sm text-muted-foreground">No line differs from the version before.</p>
        ) : (
          <pre className="max-h-80 overflow-auto rounded-lg border bg-card p-3 font-mono text-xs whitespace-pre-wrap">
            {fact.changes.map((c, i) => (
              <span key={i} className={cn("block break-words", c.kind === "added" && "text-success", c.kind === "removed" && "text-destructive line-through", c.kind === "same" && "text-muted-foreground")}>
                {c.kind === "added" ? "+ " : c.kind === "removed" ? "- " : "  "}
                {c.text}
              </span>
            ))}
          </pre>
        )}
      </div>
    </section>
  )
}
