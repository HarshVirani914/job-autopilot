// A list of short terms as removable chips with one box to add more: Enter or a comma adds,
// a pasted list (one per line, or comma separated) adds each. Suggestions, when given, show in a dropdown.

import { SuggestInput } from "@/components/suggest-input"
import { Button } from "@/components/ui/button"
import { useState } from "react"
import { XIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"

export function TagInput({ id, value, onChange, placeholder, suggestions = [] }: { id: string; value: string[]; onChange: (next: string[]) => void; placeholder?: string; suggestions?: string[] }) {
  const [text, setText] = useState("")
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
                <Button type="button" variant="ghost" size="icon-xs" aria-label={`Remove ${tag}`} className="size-4 rounded-full" onClick={() => onChange(value.filter((t) => t !== tag))}>
                  <XIcon />
                </Button>
              </Badge>
            </li>
          ))}
        </ul>
      ) : null}
      {suggestions.length > 0 ? (
        <SuggestInput
          id={id}
          value={text}
          suggestions={suggestions.filter((s) => !value.includes(s))}
          placeholder={placeholder}
          onChange={(next) => (/[\n,]/.test(next) ? add(next) : setText(next))}
          onPick={add}
          onEnter={() => add(text)}
          onBlur={() => add(text)}
        />
      ) : (
        <Input
          id={id}
          value={text}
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
      )}
    </div>
  )
}
