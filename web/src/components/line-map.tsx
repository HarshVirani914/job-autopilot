// A job's outcome as the dashboard draws it everywhere: its ink, its word, and a small mark (a dot,
// an open ring, or a buffer stop), plus the labels and durations the run views share.

import { cn } from "@/lib/utils"
import type { RunLine, Slot } from "@/api"

export type Outcome = { ink: string; label: string; open?: boolean; dashed?: boolean; stop?: boolean; faint?: boolean }

/** What a job's state means as a job state: its ink and its word. A failed job ends at a buffer stop. */
export const OUTCOME: Record<string, Outcome> = {
  submitted: { ink: "var(--success)", label: "Submitted" },
  "needs-you": { ink: "var(--warning)", label: "Needs you" },
  applying: { ink: "var(--info)", label: "Applying now", dashed: true },
  failed: { ink: "var(--destructive)", label: "Failed", open: true, stop: true },
  queued: { ink: "var(--muted-foreground)", label: "Held for your approval", open: true, faint: true },
}
const WAITING: Outcome = { ink: "var(--muted-foreground)", label: "Waiting", open: true, faint: true }

export function outcomeOf(state: string): Outcome {
  return OUTCOME[state] ?? WAITING
}

/** A job's terminus drawn small, for legends and lists: a dot, an open ring, or a buffer stop. */
export function OutcomeMark({ outcome, className }: { outcome: Outcome; className?: string }) {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className={cn("size-3.5 shrink-0", className)}>
      <circle cx={8} cy={outcome.stop ? 6 : 8} r={outcome.stop ? 4 : 5.5} fill={outcome.open ? "none" : outcome.ink} stroke={outcome.ink} strokeWidth={2.5} />
      {outcome.stop ? <path d="M 2 14 H 14" stroke={outcome.ink} strokeWidth={2.5} strokeLinecap="round" /> : null}
    </svg>
  )
}

/** A job's name as the map and the lists show it. */
export function jobLabel(slot: Pick<Slot, "id" | "company" | "title">): string {
  return [slot.company, slot.title].filter(Boolean).join(" · ") || slot.id
}

/** A length of time with its unit, so it never reads as a clock time: 45 s, 8 min, 1h 05m. */
export function duration(seconds: number): string {
  if (seconds < 60) return `${seconds} s`
  const m = Math.round(seconds / 60)
  if (m < 60) return `${m} min`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`
}

/** The run's phases with warm-up folded into discovery. */
export function stationStages(run: RunLine): { phase: string; seconds: number }[] {
  const warm = run.stages.find((s) => s.phase === "warm-up")?.seconds ?? 0
  return run.stages.filter((s) => s.phase !== "warm-up").map((s) => (s.phase === "discovery" ? { phase: s.phase, seconds: s.seconds + warm } : s))
}
