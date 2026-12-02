// The run drawn as a graph: the sources on the left, the stages in two lines, the side states
// under them. Owns where things stand on the canvas; what they show comes from the board.

import { useMemo } from "react"
import { Background, Controls, Handle, MarkerType, Position, ReactFlow, type Edge, type Node, type NodeProps, type NodeTypes } from "@xyflow/react"
import "@xyflow/react/dist/style.css"

import type { Board } from "@/core/api"
import { stageWords } from "@/core/job-sheet"
import { useTheme } from "@/components/theme-provider"
import { cn } from "@/lib/utils"

const SIDE = ["needs_you", "retrying", "closed", "skipped"]
const WIDTH = 160
const HEIGHT = 84
const STEP = 200
const ROW = HEIGHT + 56
/** Stages in the first line, so that the whole run is readable on a laptop screen. */
const FIRST_LINE = 5

type StageData = { label: string; count: number; unit: string; agents: string[]; side: boolean; onOpen: () => void }
type SourceData = { label: string; found: number; selected: number }

function StageNode({ data }: NodeProps<Node<StageData>>) {
  return (
    <button
      type="button"
      onClick={data.onOpen}
      aria-label={`${data.label}: ${data.count} ${data.unit}${data.agents.length ? `, worked on by ${data.agents.join(", ")}` : ""}`}
      className={cn(
        "flex h-full w-full cursor-pointer flex-col justify-center rounded-lg border bg-card px-3 text-left text-card-foreground hover:border-ring focus-visible:outline-2 focus-visible:outline-ring",
        data.side && "border-dashed",
        data.agents.length > 0 && "border-info ring-2 ring-info/30",
      )}
    >
      <Handle type="target" position={data.side ? Position.Top : Position.Left} className="opacity-0" />
      <span className="text-xs text-muted-foreground">{data.label}</span>
      <span className="font-mono text-xl tabular-nums">{data.count}</span>
      {data.agents.length > 0 ? <span className="truncate text-xs text-info">{data.agents.join(", ")}</span> : null}
      <Handle type="source" position={data.side ? Position.Bottom : Position.Right} className="opacity-0" />
      {data.side ? null : <Handle id="aside" type="source" position={Position.Bottom} className="opacity-0" />}
    </button>
  )
}

function SourceNode({ data }: NodeProps<Node<SourceData>>) {
  return (
    <div className="flex h-full w-full flex-col justify-center rounded-lg border bg-muted px-3">
      <span className="truncate text-xs text-muted-foreground">{data.label}</span>
      <span className="font-mono text-sm tabular-nums">{data.found} found, {data.selected} picked</span>
      <Handle type="source" position={Position.Right} className="opacity-0" />
    </div>
  )
}

const NODE_TYPES: NodeTypes = { stage: StageNode, source: SourceNode }

export function RunGraph({ board, onOpen }: { board: Board; onOpen: (stage: string) => void }) {
  const { theme } = useTheme()
  const dark = theme === "dark" || (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches)
  const { nodes, edges } = useMemo(() => draw(board, onOpen), [board, onOpen])
  return (
    <div className="h-[32rem] min-w-0 rounded-lg border" role="group" aria-label="The run as a graph of sources and stages">
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} forceColorMode={dark ? "dark" : "light"} fitView minZoom={0.2} nodesDraggable={false} nodesConnectable={false} nodesFocusable={false} edgesFocusable={false} elementsSelectable={false} zoomOnScroll={false} preventScrolling={false}>
        <Background />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  )
}

function draw(board: Board, onOpen: (stage: string) => void): { nodes: Node[]; edges: Edge[] } {
  const main = board.stages.filter((s) => !SIDE.includes(s.stage))
  const side = board.stages.filter((s) => SIDE.includes(s.stage))
  const sources = board.sources.length > 0 ? board.sources : [{ source: "no source read yet", found: 0, selected: 0 }]
  const middle = ((sources.length - 1) * (HEIGHT + 16)) / 2
  const size = { width: WIDTH, height: HEIGHT, measured: { width: WIDTH, height: HEIGHT } }
  const stage = (s: Board["stages"][number], position: { x: number; y: number }, isSide: boolean): Node => ({
    id: s.stage,
    type: "stage",
    position,
    ...size,
    // The canvas gives a node that cannot be dragged or selected no pointer events of its own.
    style: { pointerEvents: "all" },
    data: {
      label: stageWords(s.stage),
      count: s.count,
      unit: s.stage === "sourced" || s.stage === "scored" ? "postings" : "jobs",
      agents: [...new Set(board.agents.filter((a) => a.stage === s.stage).map((a) => a.agent))],
      side: isSide,
      onOpen: () => onOpen(s.stage),
    },
  })
  const nodes: Node[] = [
    ...sources.map((s, i): Node => ({ id: `source:${s.source}`, type: "source", position: { x: 0, y: i * (HEIGHT + 16) }, ...size, data: { label: stageWords(s.source), found: s.found, selected: s.selected } })),
    ...main.map((s, i) => stage(s, { x: ((i % FIRST_LINE) + 1) * STEP, y: middle + Math.floor(i / FIRST_LINE) * ROW }, false)),
    ...side.map((s, i) => stage(s, { x: (i + 1) * STEP, y: middle + 2 * ROW }, true)),
  ]
  const arrow = { type: MarkerType.ArrowClosed }
  const working = new Set(board.agents.map((a) => a.stage))
  const edges: Edge[] = [
    ...sources.map((s) => ({ id: `from:${s.source}`, source: `source:${s.source}`, target: main[0]!.stage })),
    ...main.slice(1).map((s, i) => ({ id: `to:${s.stage}`, source: main[i]!.stage, target: s.stage, type: "smoothstep", markerEnd: arrow, animated: working.has(s.stage) })),
    // One dashed line to each side state: a job can leave from any stage, which would be too many lines to read.
    ...side.map((s, i) => ({ id: `aside:${s.stage}`, source: main[FIRST_LINE + i]!.stage, sourceHandle: "aside", target: s.stage, style: { strokeDasharray: "4 4" } })),
  ]
  return { nodes, edges }
}
