// A line between two nodes with the number that has gone along it, and, while work arrives at
// its end, a dot travelling it, after React Flow UI's animated-svg-edge (MIT).

import { BaseEdge, getSmoothStepPath, type Edge, type EdgeProps } from "@xyflow/react"

export type FlowEdge = Edge<{ passed: number | null; working: boolean }, "flow">

export function FlowLine({ id, data, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd, style }: EdgeProps<FlowEdge>) {
  const [path, labelX, labelY] = getSmoothStepPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: 12 })
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches
  const passed = data?.passed ?? null
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        style={{ ...style, ...(data?.working ? { stroke: "var(--info)", strokeWidth: 2 } : {}) }}
        {...(passed === null ? {} : { label: String(passed), labelX, labelY, labelShowBg: true, labelBgPadding: [4, 2] as [number, number], labelBgBorderRadius: 4, labelStyle: { fill: "var(--foreground)", fontSize: 11 }, labelBgStyle: { fill: "var(--background)" } })}
      />
      {data?.working && !still ? (
        <circle r="4" fill="var(--info)">
          <animateMotion dur="1.6s" repeatCount="indefinite" path={path} />
        </circle>
      ) : null}
    </>
  )
}
