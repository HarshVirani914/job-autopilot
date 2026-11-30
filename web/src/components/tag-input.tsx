// A list of short terms as removable chips with one box to add more: Enter or a comma adds,
// a pasted list (one per line, or comma separated) adds each. Suggestions come from a datalist.

import { useId, useState } from "react"
import { XIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"

export function TagInput({ id, value, onChange, placeholder, suggestions = [] }: { id: string; value: string[]; onChange: (next: string[]) => void; placeholder?: string; suggestions?: string[] }) {
  const [text, setText] = useState("")
  const list = useId()
  const add = (raw: string) => {
    const terms = raw.split(/[\n,]/).map((t) => t.trim()).filter(Boolean)
    if (terms.length === 0) return
    onChange([...new Set([...value, ...terms])])
    setText("")
  }
  return (
    <div className="flex flex-col gap-2">
      {value.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5" aria-label="Added">
          {value.map((tag) => (
            <li key={tag}>
              <Badge variant="secondary" className="gap-1 pr-1">
                {tag}
                <button type="button" aria-label={`Remove ${tag}`} className="rounded-full p-0.5 hover:bg-background/60 focus-visible:ring-2 focus-visible:ring-ring" onClick={() => onChange(value.filter((t) => t !== tag))}>
                  <XIcon className="size-3" />
                </button>
              </Badge>
            </li>
          ))}
        </ul>
      ) : null}
      <Input
        id={id}
        value={text}
        list={suggestions.length ? list : undefined}
        placeholder={placeholder}
        onChange={(e) => (/[\n,]/.test(e.target.value) ? add(e.target.value) : setText(e.target.value))}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault()
            add(text)
          }
        }}
        onBlur={() => add(text)}
      />
      {suggestions.length ? <datalist id={list}>{suggestions.filter((s) => !value.includes(s)).map((s) => <option key={s} value={s} />)}</datalist> : null}
    </div>
  )
}
