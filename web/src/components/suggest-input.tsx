// A text box with a dropdown of suggestions: any text is accepted, picking a suggestion fills
// it in. Owns the dropdown; it does not check the text against the list (see choice for that).

import { useRef, type KeyboardEvent } from "react"
import { Autocomplete } from "@base-ui/react/autocomplete"

import { ComboboxContent, ComboboxItem, ComboboxList, ComboboxTrigger } from "@/components/ui/combobox"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { cn } from "@/lib/utils"

type Props = {
  id?: string
  value: string
  onChange: (value: string) => void
  suggestions: string[]
  /** A suggestion was picked from the dropdown, after onChange got the same text. */
  onPick?: (value: string) => void
  /** Enter in the box while no suggestion is highlighted. */
  onEnter?: () => void
  onBlur?: () => void
  placeholder?: string
  disabled?: boolean
  className?: string
}

export function SuggestInput({ id, value, onChange, suggestions, onPick, onEnter, onBlur, placeholder, disabled, className }: Props) {
  const box = useRef<HTMLDivElement>(null)
  const highlighted = useRef(false)
  const keyDown = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || !onEnter || highlighted.current) return
    e.preventDefault()
    onEnter()
  }
  return (
    <Autocomplete.Root
      items={suggestions}
      value={value}
      openOnInputClick
      // A box that already holds one of the suggestions offers all of them again.
      filter={(item: string, query: string) => suggestions.includes(query) || item.toLowerCase().includes(query.trim().toLowerCase())}
      onValueChange={(next, details) => {
        onChange(next)
        if (details.reason === "item-press") onPick?.(next)
      }}
      onItemHighlighted={(item) => (highlighted.current = item !== undefined)}
      onOpenChange={(open) => {
        if (!open) highlighted.current = false
      }}
      disabled={disabled}
    >
      <InputGroup ref={box} className={cn("w-full", className)}>
        <Autocomplete.Input id={id} placeholder={placeholder} onKeyDown={keyDown} onBlur={onBlur} render={<InputGroupInput disabled={disabled} />} />
        {suggestions.length > 0 ? (
          <InputGroupAddon align="inline-end">
            <InputGroupButton size="icon-xs" variant="ghost" aria-label="Show suggestions" render={<ComboboxTrigger />} disabled={disabled} />
          </InputGroupAddon>
        ) : null}
      </InputGroup>
      {suggestions.length > 0 ? (
        <ComboboxContent anchor={box}>
          <Autocomplete.Empty className="px-2 py-2 text-sm text-muted-foreground empty:p-0">No suggestion matches; your text is kept.</Autocomplete.Empty>
          <ComboboxList>
            {(item: string) => (
              <ComboboxItem key={item} value={item}>
                {item}
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxContent>
      ) : null}
    </Autocomplete.Root>
  )
}
