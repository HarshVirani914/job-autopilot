// Tonight's run as a line on a rail map: the phases are stations, the line is solid up to the
// phase the run is in, and every job the night selected branches off towards a terminus whose
// colour is its outcome. The empty slots of the night stay as faint stubs, so a night that
// selected fewer jobs than it could reads at a glance. Drawn from data on every poll.

import { cn } from "@/lib/utils"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { RunLine, Slot } from "@/api"

const STATIONS = [
  { phase: "discovery", label: "Discover" },
  { phase: "selection", label: "Select" },
  { phase: "tailoring", label: "Tailor" },
  { phase: "applying", label: "Apply" },
  { phase: "reporting", label: "Report" },
] as const

const W = 1000
const LINE_Y = 64
const BRANCH_Y = 226
const X0 = 40
const X1 = W - 40
const stationX = (i: number) => X0 + (i * (X1 - X0)) / (STATIONS.length - 1)

export type Outcome = { ink: string; label: string; open?: boolean; dashed?: boolean; stop?: boolean; faint?: boolean }

/** What a job's state means on the map: its ink and its word. A failed job ends at a buffer stop. */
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

/** The run's phases as the stations show them, with warm-up folded into discovery. */
export function stationStages(run: RunLine): { phase: string; seconds: number }[] {
  const warm = run.stages.find((s) => s.phase === "warm-up")?.seconds ?? 0
  return run.stages.filter((s) => s.phase !== "warm-up").map((s) => (s.phase === "discovery" ? { phase: s.phase, seconds: s.seconds + warm } : s))
}

export function LineMap({ run, slots, capacity, className }: { run: RunLine | null; slots: Slot[]; capacity: number; className?: string }) {
  const phaseIndex = run ? Math.max(0, STATIONS.findIndex((s) => s.phase === run.phase)) : -1
  const finished = run?.status === "finished"
  const reached = finished ? STATIONS.length - 1 : phaseIndex
  const stations = run ? stationStages(run) : []

  // Branches leave the line between Tailor and Report: one per selected job, then the empty slots.
  const count = Math.max(capacity, slots.length)
  const from = stationX(2) + 24
  const to = stationX(4) - 24
  const step = count > 1 ? (to - from) / (count - 1) : 0
  const ordered = [...slots].sort((a, b) => order(a.state) - order(b.state))

  return (
    <svg
      viewBox={`0 0 ${W} 276`}
      role="img"
      aria-label={summary(run, slots, capacity)}
      className={cn("h-auto w-full overflow-visible", className)}
    >
      {/* The line: solid where the run has been, dotted ahead. */}
      <line x1={X0} y1={LINE_Y} x2={X1} y2={LINE_Y} stroke="var(--line)" strokeOpacity={0.35} strokeWidth={6} strokeLinecap="round" strokeDasharray="1 12" />
      {reached >= 0 ? (
        <line x1={X0} y1={LINE_Y} x2={stationX(reached)} y2={LINE_Y} stroke="var(--line)" strokeWidth={7} strokeLinecap="round" className="line-draw" pathLength={1} />
      ) : null}

      {/* Branches: a 45-degree turn off the line, then straight down to the terminus. */}
      {Array.from({ length: count }, (_, i) => {
        const x = from + i * step
        const slot = ordered[i]
        const o = slot ? outcomeOf(slot.state) : null
        const bend = 36 + (i % 3) * 14
        const d = `M ${x - bend} ${LINE_Y} L ${x} ${LINE_Y + bend} L ${x} ${BRANCH_Y}`
        if (!slot || !o) {
          return <path key={`empty-${i}`} d={`M ${x} ${BRANCH_Y - 26} L ${x} ${BRANCH_Y}`} stroke="var(--border)" strokeWidth={2} strokeLinecap="round" fill="none" />
        }
        const name = `${jobLabel(slot)}: ${o.label}`
        return (
          <Tooltip key={slot.id}>
            <TooltipTrigger
              render={<a href={slot.state === "needs-you" ? `#job=${encodeURIComponent(slot.id)}` : undefined} tabIndex={0} aria-label={name} className="terminus outline-none" />}
            >
              <path d={d} stroke={o.ink} strokeWidth={3} strokeLinejoin="round" fill="none" strokeDasharray={o.dashed ? "5 6" : undefined} strokeOpacity={o.faint ? 0.55 : 1} pathLength={o.dashed ? undefined : 1} className={o.dashed ? undefined : "branch-draw"} style={{ animationDelay: `${i * 40}ms` }} />
              <g key={slot.state} className="terminus-land">
                <circle cx={x} cy={BRANCH_Y + 9} r={7} fill={o.open ? "var(--well)" : o.ink} stroke={o.ink} strokeWidth={3} />
                {o.stop ? <path d={`M ${x - 9} ${BRANCH_Y + 23} H ${x + 9}`} stroke={o.ink} strokeWidth={4} strokeLinecap="round" /> : null}
              </g>
              <rect x={x - 13} y={BRANCH_Y - 6} width={26} height={38} rx={6} fill="transparent" className="terminus-focus" />
            </TooltipTrigger>
            <TooltipContent>{name}</TooltipContent>
          </Tooltip>
        )
      })}

      {/* Stations, with the time the run spent in each phase. */}
      {STATIONS.map((s, i) => {
        const x = stationX(i)
        const stage = stations.find((st) => st.phase === s.phase)
        const current = !finished && i === phaseIndex && run?.status === "running"
        const passed = i <= reached
        return (
          <g key={s.phase}>
            {current ? <circle cx={x} cy={LINE_Y} r={20} fill="var(--line)" opacity={0.25} className="station-pulse" /> : null}
            <circle cx={x} cy={LINE_Y} r={current ? 13 : 10} fill={current ? "var(--line)" : "var(--well)"} stroke={passed ? "var(--foreground)" : "var(--muted-foreground)"} strokeWidth={4} />
            <text x={x} y={LINE_Y - 40} textAnchor="middle" className={cn("text-[15px]", current ? "fill-foreground font-semibold" : passed ? "fill-foreground" : "fill-muted-foreground")}>
              {s.label}
            </text>
            {stage && stage.seconds > 0 ? (
              <text x={x} y={LINE_Y - 22} textAnchor="middle" className="fill-muted-foreground font-mono text-[13px]">
                {duration(stage.seconds)}
              </text>
            ) : null}
          </g>
        )
      })}
    </svg>
  )
}

/** Terminus order: what is done first, then what needs the user, then the rest. */
function order(state: string): number {
  return ["submitted", "failed", "needs-you", "applying", "queued"].indexOf(state) + 1 || 9
}

function summary(run: RunLine | null, slots: Slot[], capacity: number): string {
  if (!run) return "No run yet."
  const n = (state: string) => slots.filter((s) => s.state === state).length
  return `Night ${run.number} is in phase ${run.phase}, ${run.status}. ${n("submitted")} submitted, ${n("needs-you")} need you, ${slots.length} of ${capacity} slots used.`
}
