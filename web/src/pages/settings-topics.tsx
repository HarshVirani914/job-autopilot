// The settings that need no page of their own, drawn from what the server says each setting is: its
// topic, kind, default and whether it needs a restart. Edits are checked by the server as you type
// (the same checks the pipeline makes), shown as a list of what would change, and saved whole or
// not at all. A reset puts a setting back to its default.

import { useEffect, useMemo, useRef, useState } from "react"
import { RotateCcwIcon, SaveIcon } from "lucide-react"

import { control, type SettingChange, type SettingItem, type SettingKind, type SettingProblem } from "@/api"
import { NoticeAlert, errorText, type Notice } from "@/components/frame"
import { RestartNotice } from "@/components/restart-notice"
import { SettingRow, SettingsGroup } from "@/components/setting"
import { TagInput } from "@/components/tag-input"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { usePoll } from "@/lib/use-poll"

/** What an edit holds while it is typed: the text of a number or of JSON, the list of terms, a switch. */
type Raw = string | string[] | boolean | null

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** The editable form of a stored value. */
function toRaw(kind: SettingKind, value: unknown): Raw {
  switch (kind.type) {
    case "terms":
      return Array.isArray(value) ? (value as string[]) : []
    case "bool":
      return value === true
    case "int":
    case "number":
      return value === null || value === undefined ? "" : String(value)
    case "json":
      return JSON.stringify(value, null, 2)
    default:
      return value === null || value === undefined ? "" : String(value)
  }
}

/** The value a typed edit means, or the reason it is no value. */
function fromRaw(kind: SettingKind, raw: Raw): { ok: true; value: unknown } | { ok: false; message: string } {
  switch (kind.type) {
    case "int":
    case "number": {
      const text = String(raw).trim()
      if (text === "") return kind.nullable ? { ok: true, value: null } : { ok: false, message: "needs a number" }
      const n = Number(text)
      return Number.isFinite(n) ? { ok: true, value: n } : { ok: false, message: "is not a number" }
    }
    case "json":
      try {
        return { ok: true, value: JSON.parse(String(raw)) }
      } catch {
        return { ok: false, message: "is not valid JSON" }
      }
    case "email":
      return { ok: true, value: String(raw).trim() === "" && kind.nullable ? null : String(raw) }
    default:
      return { ok: true, value: raw }
  }
}

function show(value: unknown): string {
  if (value === null || value === undefined || value === "") return "none"
  if (typeof value === "boolean") return value ? "on" : "off"
  const text = Array.isArray(value) ? (value.length === 0 ? "none" : value.join(", ")) : typeof value === "object" ? JSON.stringify(value) : String(value)
  return text.length > 90 ? `${text.slice(0, 87)}...` : text
}

export function TopicsForm({ topics }: { topics: string[] }) {
  const all = usePoll(control.settingsAll, 0)
  const [raws, setRaws] = useState<Record<string, Raw>>({})
  const [resets, setResets] = useState<string[]>([])
  const [problems, setProblems] = useState<SettingProblem[]>([])
  const [changes, setChanges] = useState<SettingChange[]>([])
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<Notice>(null)
  const [restart, setRestart] = useState(false)

  const items = useMemo(() => new Map((all.data?.topics ?? []).flatMap((t) => t.settings.map((s) => [s.key, s] as const))), [all.data])

  // The edits the server must judge: what differs from what is saved, and what is reset.
  const edit = useMemo(() => {
    const set: Record<string, unknown> = {}
    const typing: SettingProblem[] = []
    for (const [key, raw] of Object.entries(raws)) {
      const item = items.get(key)
      if (!item || resets.includes(key)) continue
      const parsed = fromRaw(item.kind, raw)
      if (!parsed.ok) typing.push({ key, message: parsed.message })
      else if (!same(parsed.value, item.value)) set[key] = parsed.value
    }
    return { set, typing, reset: resets.filter((k) => items.get(k)?.isSet) }
  }, [raws, resets, items])

  // Ask the server what the edit would do, a moment after the last keystroke.
  const asked = useRef(0)
  useEffect(() => {
    const none = Object.keys(edit.set).length === 0 && edit.reset.length === 0
    if (none) {
      setChanges([])
      setProblems(edit.typing)
      return
    }
    const turn = ++asked.current
    const timer = window.setTimeout(() => {
      control
        .previewSettings({ set: edit.set, reset: edit.reset })
        .then((r) => {
          if (turn !== asked.current) return
          setChanges(r.changes)
          setProblems([...edit.typing, ...r.problems])
          setRestart(r.restart)
        })
        .catch((e: unknown) => {
          if (turn === asked.current) setProblems([...edit.typing, { key: "", message: errorText(e) }])
        })
    }, 350)
    return () => window.clearTimeout(timer)
  }, [edit])

  if (!all.data) return all.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the settings", text: all.error }} /> : <Skeleton className="h-96" />

  const dirty = Object.keys(edit.set).length > 0 || edit.reset.length > 0
  const set = (item: SettingItem, raw: Raw) => {
    setResets((r) => r.filter((k) => k !== item.key))
    setRaws((r) => ({ ...r, [item.key]: raw }))
  }
  const reset = (item: SettingItem) => {
    setRaws((r) => ({ ...r, [item.key]: toRaw(item.kind, item.default) }))
    setResets((r) => [...new Set([...r, item.key])])
  }
  const undo = () => {
    setRaws({})
    setResets([])
    setProblems([])
    setChanges([])
  }
  const save = async () => {
    setSaving(true)
    try {
      const done = await control.applySettings({ set: edit.set, reset: edit.reset })
      setNotice(null)
      setRestart(done.restart)
      undo()
      await all.refresh()
      setNotice({ tone: "info", title: done.changes.length === 1 ? "Saved one setting" : `Saved ${done.changes.length} settings`, text: done.restart ? "Part of this takes effect when the services restart." : "The next run uses these settings." })
    } catch (e) {
      setNotice({ tone: "error", title: "Nothing was saved", text: errorText(e) })
    } finally {
      setSaving(false)
    }
  }
  const problemOf = (key: string) => problems.find((p) => p.key === key)?.message
  const general = problems.filter((p) => !items.has(p.key))

  return (
    <div className="flex flex-col gap-6">
      <NoticeAlert notice={notice} />
      {notice?.tone === "info" && restart ? <RestartNotice /> : null}
      {topics.map((name) => {
        const topic = all.data?.topics.find((t) => t.name === name)
        if (!topic) return null
        return (
          <SettingsGroup key={name} title={name}>
            {topic.settings.map((item) => {
              const raw = item.key in raws ? (raws[item.key] as Raw) : toRaw(item.kind, item.value)
              const atDefault = same(fromRaw(item.kind, raw), { ok: true, value: item.default })
              const message = problemOf(item.key)
              return (
                <SettingRow
                  key={item.key}
                  label={item.label}
                  htmlFor={item.key}
                  hint={
                    <>
                      {item.help}
                      {item.restart ? <Badge variant="outline" className="ml-2 align-middle">needs a restart</Badge> : null}
                    </>
                  }
                >
                  <Control item={item} raw={raw} invalid={message !== undefined} onChange={(r) => set(item, r)} />
                  {message ? <p role="alert" className="text-xs text-destructive">{item.label} {message}</p> : null}
                  {!atDefault && (item.isSet || item.key in raws) ? (
                    <button type="button" onClick={() => reset(item)} className="flex w-fit items-center gap-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
                      <RotateCcwIcon className="size-3" /> Reset to default ({show(item.default)})
                    </button>
                  ) : null}
                </SettingRow>
              )
            })}
          </SettingsGroup>
        )
      })}
      {general.length > 0 ? <p role="alert" className="text-sm text-destructive">{general.map((p) => p.message).join(" ")}</p> : null}
      {dirty ? (
        <section aria-label="What would change" className="flex flex-col gap-3 rounded-lg border bg-card p-4">
          <h2 className="text-sm font-medium">{problems.length > 0 ? "Fix what is marked, then save" : changes.length === 0 ? "Checking your changes" : changes.length === 1 ? "One change" : `${changes.length} changes`}</h2>
          <ul className="flex flex-col gap-1.5 text-sm">
            {changes.map((c) => (
              <li key={c.key} className="grid gap-x-3 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]">
                <span className="font-medium">
                  {c.label}
                  {c.restart ? <span className="ml-1.5 text-xs font-normal text-muted-foreground">(restart)</span> : null}
                </span>
                <span className="min-w-0 break-words text-muted-foreground">
                  <span className="line-through decoration-muted-foreground/50">{show(c.from)}</span> <span aria-hidden>→</span> <span className="text-foreground">{show(c.to)}</span>
                </span>
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            <Button type="button" disabled={saving || problems.length > 0 || changes.length === 0} onClick={() => void save()}>
              {saving ? <Spinner data-icon="inline-start" /> : <SaveIcon data-icon="inline-start" />}
              Save
            </Button>
            <Button type="button" variant="ghost" disabled={saving} onClick={undo}>
              Undo changes
            </Button>
          </div>
        </section>
      ) : null}
    </div>
  )
}

/** The input for one setting, by its kind. */
function Control({ item, raw, invalid, onChange }: { item: SettingItem; raw: Raw; invalid: boolean; onChange: (raw: Raw) => void }) {
  const k = item.kind
  if (k.type === "terms") return <TagInput id={item.key} value={raw as string[]} onChange={onChange} placeholder="Add one and press Enter" />
  if (k.type === "bool") return <Switch id={item.key} aria-label={item.label} checked={raw === true} onCheckedChange={onChange} />
  if (k.type === "choice")
    return (
      <select id={item.key} value={String(raw)} onChange={(e) => onChange(e.target.value)} className="h-8 w-44 rounded-lg border border-input bg-transparent px-2 text-sm focus-visible:border-ring focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30">
        {k.options.map((o) => (
          <option key={o} value={o}>
            {o || "(automatic)"}
          </option>
        ))}
      </select>
    )
  if (k.type === "json") return <Textarea id={item.key} aria-invalid={invalid} className="max-h-64 min-h-24 overflow-auto font-mono text-xs" value={String(raw)} onChange={(e) => onChange(e.target.value)} />
  if (k.type === "int" || k.type === "number") return <Input id={item.key} aria-invalid={invalid} className="w-32 font-mono" inputMode="decimal" placeholder={k.nullable ? "no limit" : undefined} value={String(raw)} onChange={(e) => onChange(e.target.value)} />
  return (
    <Input
      id={item.key}
      aria-invalid={invalid}
      type={k.type === "clock" ? "time" : "text"}
      className={k.type === "clock" ? "w-32" : "max-w-md"}
      placeholder={k.type === "text" ? k.placeholder : undefined}
      value={String(raw)}
      onChange={(e) => onChange(e.target.value)}
    />
  )
}
