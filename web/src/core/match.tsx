// How well a tailored job matches, on its sheet: the percentage and its band, the three parts
// with their weights, and which must-haves are covered or missing. Shows what the gate recorded;
// the rule is the core's.

import { Badge } from "@/components/ui/badge"
import type { JobRecord, Match } from "@/core/api"

const BANDS: Record<Match["band"], string> = { apply: "apply band", ask: "ask band", skip: "skip band" }

/** The match the gate last recorded for a job, or null before it was gated. */
export const matchOf = (record: JobRecord): Match | null => (record.stages.findLast((s) => s.stage === "gated")?.produced.match as Match | undefined) ?? null

export function MatchBreakdown({ match }: { match: Match }) {
  const { mustHaves, roleType, angle } = match
  const parts = [
    ["Must-haves", mustHaves],
    [`Kind of role: ${roleType.type.replaceAll("-", " ")}`, roleType],
    [angle.angle ? `Angle: ${angle.angle}` : "Angle: none", angle],
  ] as const
  const rows = [
    ["Covered", mustHaves.have],
    ["Partly", mustHaves.partially],
    ["Missing", mustHaves.missing],
  ] as const
  return (
    <section className="flex flex-col gap-2">
      <h3 className="flex items-center gap-2 font-medium">
        Match <span className="font-mono tabular-nums">{match.percent}%</span>
        <Badge variant="outline">{BANDS[match.band]}</Badge>
      </h3>
      <dl className="flex flex-col gap-2">
        {parts.map(([name, part]) => (
          <div key={name} className="flex flex-col gap-1">
            <div className="flex justify-between gap-4">
              <dt className="text-muted-foreground">{name}</dt>
              <dd className="font-mono tabular-nums">
                {part.percent}%<span className="text-muted-foreground"> of weight {Math.round(part.weight * 100)}</span>
              </dd>
            </div>
            <div aria-hidden className="h-1.5 rounded-full bg-muted">
              <div className="h-full rounded-full bg-primary" style={{ width: `${part.percent}%` }} />
            </div>
          </div>
        ))}
      </dl>
      <dl className="flex flex-col gap-0.5 text-xs">
        {rows.map(([name, musts]) =>
          musts.length === 0 ? null : (
            <div key={name}>
              <dt className="inline text-muted-foreground">{name}: </dt>
              <dd className="inline">{musts.join("; ")}</dd>
            </div>
          ),
        )}
      </dl>
      {match.withinTolerance ? null : <p className="text-xs">Misses more must-haves than the {match.tolerance} you tolerate.</p>}
    </section>
  )
}
