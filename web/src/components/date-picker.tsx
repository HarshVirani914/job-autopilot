// A day picked from a calendar in a popover, held as YYYY-MM-DD or empty. Owns the
// conversion to and from the local day; it does not hold times of day.

import { useState } from "react"
import { CalendarIcon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Calendar } from "@/components/ui/calendar"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"

/** Local midnight of YYYY-MM-DD; parsing the string itself would give UTC and shift the day. */
function toDay(value: string): Date | undefined {
  const [y, m, d] = value.split("-").map(Number)
  return y && m && d ? new Date(y, m - 1, d) : undefined
}

const pad = (n: number) => String(n).padStart(2, "0")
const toValue = (day: Date) => `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`

export function DatePicker({ id, value, onChange }: { id: string; value: string; onChange: (value: string) => void }) {
  const [open, setOpen] = useState(false)
  const day = toDay(value)
  return (
    <div className="flex gap-1">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger render={<Button id={id} type="button" variant="outline" className={cn("flex-1 justify-start font-normal", !day && "text-muted-foreground")} />}>
          <CalendarIcon data-icon="inline-start" />
          {day ? day.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : "Pick a day"}
        </PopoverTrigger>
        <PopoverContent className="w-auto p-0" align="start">
          <Calendar
            mode="single"
            selected={day}
            defaultMonth={day}
            onSelect={(next) => {
              onChange(next ? toValue(next) : "")
              setOpen(false)
            }}
          />
        </PopoverContent>
      </Popover>
      {day ? (
        <Button type="button" variant="ghost" size="icon" aria-label="Clear the day" onClick={() => onChange("")}>
          <XIcon />
        </Button>
      ) : null}
    </div>
  )
}
