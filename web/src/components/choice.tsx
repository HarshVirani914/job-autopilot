// One value picked from a short fixed list, in the shadcn Select. Owns showing the picked
// option's label in the closed box; it does not take free text (see suggest-input).

import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { cn } from "@/lib/utils"

export type Option = { value: string; label: string }

export function Choice({ id, label, value, options, onChange, disabled, className, size }: { id?: string; label?: string; value: string; options: Option[]; onChange: (value: string) => void; disabled?: boolean; className?: string; size?: "sm" | "default" }) {
  return (
    <Select value={value} onValueChange={(v) => v !== null && onChange(v)} disabled={disabled}>
      <SelectTrigger id={id} aria-label={label} size={size} className={cn("w-44", className)}>
        <SelectValue>{options.find((o) => o.value === value)?.label ?? value}</SelectValue>
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false}>
        <SelectGroup>
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  )
}
