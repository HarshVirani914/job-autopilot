// The cover letter of a job that waits for approval, shown paragraph by paragraph so the
// user can reword or take out, then save, or save and approve in one step.

import { useState } from "react"
import { FileTextIcon } from "lucide-react"

import { core, type Paragraph } from "@/core/api"
import { NoticeAlert, errorText, type Notice } from "@/components/frame"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"

export function Letter({ jobId, onDecided }: { jobId: string; onDecided: () => Promise<void> }) {
  const [paragraphs, setParagraphs] = useState<Paragraph[] | null>(null)
  const [texts, setTexts] = useState<string[]>([])
  const [busy, setBusy] = useState<"open" | "save" | "approve" | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  const changed = (paragraphs ?? []).filter((p) => texts[p.index] !== p.text).map((p) => ({ index: p.index, text: texts[p.index] ?? "" }))

  const load = async () => {
    const letter = await core.letter(jobId)
    setParagraphs(letter.paragraphs)
    setTexts(letter.paragraphs.map((p) => p.text))
  }
  const run = async (doing: NonNullable<typeof busy>, work: () => Promise<unknown>, said?: string) => {
    setBusy(doing)
    setNotice(null)
    try {
      await work()
      if (said) setNotice({ tone: "info", title: said, text: "" })
    } catch (error) {
      setNotice({ tone: "error", title: "That did not work", text: errorText(error) })
    } finally {
      setBusy(null)
    }
  }
  const save = (approve: boolean) =>
    run(approve ? "approve" : "save", async () => {
      await core.editLetter(jobId, changed, approve)
      if (approve) await onDecided()
      else await load()
    }, "Saved and checked")

  if (!paragraphs)
    return (
      <div className="flex flex-col gap-2">
        <Button variant="outline" size="sm" className="self-start" disabled={busy !== null} onClick={() => void run("open", load)}>
          {busy === "open" ? <Spinner data-icon="inline-start" /> : <FileTextIcon data-icon="inline-start" />}
          Read or edit the letter
        </Button>
        <NoticeAlert notice={notice} />
      </div>
    )
  return (
    <FieldGroup>
      {paragraphs.map((p) => (
        <Field key={p.index}>
          <FieldLabel htmlFor={`${jobId}-p${p.index}`}>{p.heading || `Paragraph ${p.index + 1}`}</FieldLabel>
          <Textarea id={`${jobId}-p${p.index}`} maxLength={5000} disabled={busy !== null} value={texts[p.index] ?? ""} onChange={(e) => setTexts((all) => all.map((t, i) => (i === p.index ? e.target.value : t)))} />
        </Field>
      ))}
      <Field>
        <FieldDescription>You can cut words, swap synonyms or empty a paragraph to take it out. New claims are refused: add them to your library first.</FieldDescription>
      </Field>
      <NoticeAlert notice={notice} />
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" size="sm" disabled={busy !== null || changed.length === 0} onClick={() => void save(false)}>
          {busy === "save" ? <Spinner data-icon="inline-start" /> : null}
          Save
        </Button>
        <Button size="sm" disabled={busy !== null || changed.length === 0} onClick={() => void save(true)}>
          {busy === "approve" ? <Spinner data-icon="inline-start" /> : null}
          Save and approve
        </Button>
      </div>
    </FieldGroup>
  )
}
