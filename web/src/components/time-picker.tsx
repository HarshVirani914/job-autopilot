// A time of day on the 24 hour clock, picked as hour and minute and held as HH:MM. Owns the
// two lists; it does not hold dates or time zones.

import { Choice } from "@/components/choice"

const numbers = (count: number) => Array.from({ length: count }, (_, i) => String(i).padStart(2, "0")).map((n) => ({ value: n, label: n }))
const HOURS = numbers(24)
const MINUTES = numbers(60)

export function TimePicker({ id, label, value, onChange }: { id: string; label: string; value: string; onChange: (value: string) => void }) {
  const [hour = "", minute = ""] = value.split(":")
  return (
    <div className="flex items-center gap-1" role="group" aria-label={label}>
      <Choice id={id} label={`${label}, hour`} className="w-18 font-mono" value={hour} options={HOURS} onChange={(h) => onChange(`${h}:${minute || "00"}`)} />
      <span aria-hidden>:</span>
      <Choice label={`${label}, minute`} className="w-18 font-mono" value={minute} options={MINUTES} onChange={(m) => onChange(`${hour || "00"}:${m}`)} />
    </div>
  )
}
