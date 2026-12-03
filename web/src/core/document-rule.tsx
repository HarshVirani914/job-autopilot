// The form for one upload rule: which document goes with an application, under which name the
// employer sees it and for which jobs. Owns the form's fields; the command checks the rule.

import { useState, type FormEvent } from "react"

import { Choice } from "@/components/choice"
import { SuggestInput } from "@/components/suggest-input"
import { Button } from "@/components/ui/button"
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel, FieldTitle } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import type { DocumentRule, PerLanguage, RuleInput } from "@/core/api"

const ROLE_TYPES = ["werkstudent", "internship", "thesis", "full-time", "part-time", "freelance", "unknown"]

const variant = (value: PerLanguage | undefined, language: "en" | "de") => (value === undefined ? "" : typeof value === "string" ? (language === "en" ? value : "") : (value[language] ?? ""))

/** One value for every language when there is no German variant. */
const joined = (en: string, de: string): PerLanguage => (de.trim() ? { ...(en.trim() ? { en: en.trim() } : {}), de: de.trim() } : en.trim())

export function RuleForm({ rule, files, busy, onSave, onCancel }: { rule: DocumentRule | null; files: string[]; busy: boolean; onSave: (input: RuleInput) => void; onCancel: () => void }) {
  const [id, setId] = useState(rule?.id ?? "")
  const [from, setFrom] = useState<"documents" | "application">(rule?.from ?? "documents")
  const [file, setFile] = useState({ en: variant(rule?.file, "en"), de: variant(rule?.file, "de") })
  const [name, setName] = useState({ en: variant(rule?.name, "en"), de: variant(rule?.name, "de") })
  const [roles, setRoles] = useState(rule?.roleTypes ?? [])
  const [letterOnly, setLetterOnly] = useState(rule?.coverLetter ?? false)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    onSave({ id: id.trim(), from, file: joined(file.en, file.de), name: joined(name.en, name.de), role_types: roles, cover_letter: letterOnly })
  }
  return (
    <form onSubmit={submit} aria-label={rule ? `Rule ${rule.id}` : "New rule"} className="flex flex-col gap-4 rounded-lg border bg-card p-4">
      <FieldGroup className="gap-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="rule-id">Rule name</FieldLabel>
            <Input id="rule-id" required readOnly={rule !== null} placeholder="transcript" value={id} onChange={(e) => setId(e.target.value)} />
          </Field>
          <Field>
            <FieldLabel htmlFor="rule-from">The document is</FieldLabel>
            <Choice id="rule-from" className="w-full" value={from} onChange={(v) => setFrom(v as typeof from)} options={[{ value: "documents", label: "one of yours" }, { value: "application", label: "built for each job" }]} />
          </Field>
          {(["en", "de"] as const).map((l) => (
            <Field key={`file-${l}`}>
              <FieldLabel htmlFor={`rule-file-${l}`}>{l === "en" ? "File" : "File for German applications (optional)"}</FieldLabel>
              <SuggestInput id={`rule-file-${l}`} value={file[l]} suggestions={from === "documents" ? files : ["cv.pdf", "cover-letter.pdf"]} placeholder={l === "en" ? "transcript.pdf" : "the same file"} onChange={(v) => setFile((f) => ({ ...f, [l]: v }))} />
            </Field>
          ))}
          {(["en", "de"] as const).map((l) => (
            <Field key={`name-${l}`}>
              <FieldLabel htmlFor={`rule-name-${l}`}>{l === "en" ? "Name the employer sees" : "German name (optional)"}</FieldLabel>
              <Input id={`rule-name-${l}`} required={l === "en" && !name.de} placeholder={l === "en" ? "Transcript.pdf" : "the same name"} value={name[l]} onChange={(e) => setName((n) => ({ ...n, [l]: e.target.value }))} />
            </Field>
          ))}
        </div>
        <Field>
          <FieldLabel id="rule-roles">Only for these role types</FieldLabel>
          <ToggleGroup multiple variant="outline" size="sm" className="flex-wrap" aria-labelledby="rule-roles" value={roles} onValueChange={(v: string[]) => setRoles(v)}>
            {ROLE_TYPES.map((r) => (
              <ToggleGroupItem key={r} value={r}>{r}</ToggleGroupItem>
            ))}
          </ToggleGroup>
          <FieldDescription>With none picked, every job gets it.</FieldDescription>
        </Field>
        <FieldLabel htmlFor="rule-letter">
          <Field orientation="horizontal">
            <FieldContent>
              <FieldTitle>Only with a cover letter</FieldTitle>
            </FieldContent>
            <Switch id="rule-letter" checked={letterOnly} onCheckedChange={setLetterOnly} />
          </Field>
        </FieldLabel>
      </FieldGroup>
      <div className="flex gap-2">
        <Button type="submit" disabled={busy}>Save the rule</Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  )
}
