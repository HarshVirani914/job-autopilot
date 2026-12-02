// The run drawn as a graph: the sources on the left, the stages in two lines, the side states
// under them, and on each line how many have gone along it. Owns where things stand on the
// canvas; what they show comes from the board.

import { useEffect, useMemo, useRef } from "react"
import { Background, Controls, Handle, MarkerType, Position, ReactFlow, type Edge, type EdgeTypes, type Node, type NodeProps, type NodeTypes, useReactFlow } from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import { BanIcon, CircleCheckIcon, DoorClosedIcon, FileTextIcon, GaugeIcon, HandIcon, ListChecksIcon, PackageIcon, RadarIcon, RotateCwIcon, SendIcon, ShieldCheckIcon, SkipForwardIcon, type LucideIcon } from "lucide-react"

import { BaseNode } from "@/components/flow/base-node"
import { FlowLine, type FlowEdge } from "@/components/flow/flow-edge"
import { NodeStatus } from "@/components/flow/node-status"
import { useTheme } from "@/components/theme-provider"
import type { Board } from "@/core/api"
import { stageWords } from "@/core/job-sheet"
import { cn } from "@/lib/utils"

const FIT = { padding: "32px" as const }
const SIDE = ["needs_you", "retrying", "closed", "skipped"]
const WIDTH = 170
const HEIGHT = 88
const STEP = 230
const ROW = HEIGHT + 72
/** Stages in the first line, so that the whole run is readable on a laptop screen. */
const FIRST_LINE = 5

const ICONS: Record<string, LucideIcon> = {
  sourced: RadarIcon,
  scored: GaugeIcon,
  selected: ListChecksIcon,
  checked_open: ShieldCheckIcon,
  tailored: FileTextIcon,
  gated: ShieldCheckIcon,
  staged: PackageIcon,
  applying: SendIcon,
  applied: CircleCheckIcon,
  needs_you: HandIcon,
  retrying: RotateCwIcon,
  closed: DoorClosedIcon,
  skipped: SkipForwardIcon,
}

type StageData = { stage: string; count: number; unit: string; agents: string[]; side: boolean; onOpen: () => void }
type SourceData = { label: string; found: number; selected: number }

function StageNode({ data }: NodeProps<Node<StageData>>) {
  const Icon = ICONS[data.stage] ?? BanIcon
  const label = stageWords(data.stage)
  const working = data.agents.length > 0
  const filled = data.count > 0
  return (
    <NodeStatus working={working}>
      <BaseNode
        onClick={data.onOpen}
        aria-label={`${label}: ${data.count} ${data.unit}${working ? `, worked on by ${data.agents.join(", ")}` : ""}`}
        className={cn(
          data.side && "border-dashed",
          working && "border-transparent",
          filled && data.stage === "applied" && "border-success",
          filled && (data.stage === "needs_you" || data.stage === "retrying") && "border-warning",
        )}
      >
        <Handle type="target" position={data.side ? Position.Top : Position.Left} className="opacity-0" />
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Icon aria-hidden className="size-3.5 shrink-0" />
          {label}
        </span>
        <span className="font-mono text-xl leading-tight tabular-nums">{data.count}</span>
        <span className={cn("truncate text-xs", working ? "text-info" : "text-muted-foreground")}>{working ? data.agents.join(", ") : data.unit}</span>
        <Handle type="source" position={data.side ? Position.Bottom : Position.Right} className="opacity-0" />
        {data.side ? null : <Handle id="aside" type="source" position={Position.Bottom} className="opacity-0" />}
      </BaseNode>
    </NodeStatus>
  )
}

function SourceNode({ data }: NodeProps<Node<SourceData>>) {
  return (
    <a href="#sources" className="flex h-full w-full flex-col justify-center rounded-lg border bg-muted px-3 hover:ring-1 hover:ring-ring focus-visible:outline-2 focus-visible:outline-ring">
      <span className="truncate text-xs text-muted-foreground">{data.label}</span>
      <span className="font-mono text-sm tabular-nums">{data.found} found, {data.selected} picked</span>
      <Handle type="source" position={Position.Right} className="opacity-0" />
    </a>
  )
}

const NODE_TYPES: NodeTypes = { stage: StageNode, source: SourceNode }
const EDGE_TYPES: EdgeTypes = { flow: FlowLine }

export function RunGraph({ board, onOpen }: { board: Board; onOpen: (stage: string) => void }) {
  const { theme } = useTheme()
  const dark = theme === "dark" || (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches)
  const { nodes, edges } = useMemo(() => draw(board, onOpen), [board, onOpen])
  return (
    <div className="h-[34rem] min-w-0 rounded-lg border" role="group" aria-label="The run as a graph of sources and stages">
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} edgeTypes={EDGE_TYPES} forceColorMode={dark ? "dark" : "light"} fitView fitViewOptions={FIT} minZoom={0.2} nodesDraggable={false} nodesConnectable={false} nodesFocusable={false} edgesFocusable={false} elementsSelectable={false} zoomOnScroll={false} preventScrolling={false}>
        <Background />
        <Controls showInteractive={false} />
        <KeepFitted />
      </ReactFlow>
    </div>
  )
}

/** The canvas fits itself only once, often before its box has its final size, which cuts nodes off. */
function KeepFitted() {
  const { fitView } = useReactFlow()
  const box = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const canvas = box.current?.closest(".react-flow")
    if (!canvas) return
    const watch = new ResizeObserver(() => void fitView(FIT))
    watch.observe(canvas)
    return () => watch.disconnect()
  }, [fitView])
  return <span ref={box} hidden />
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
      stage: s.stage,
      count: s.count,
      unit: s.stage === "sourced" || s.stage === "scored" ? (s.count === 1 ? "posting" : "postings") : s.count === 1 ? "job here" : "jobs here",
      agents: [...new Set(board.agents.filter((a) => a.stage === s.stage).map((a) => a.agent))],
      side: isSide,
      onOpen: () => onOpen(s.stage),
    },
  })
  const nodes: Node[] = [
    ...sources.map((s, i): Node => ({ id: `source:${s.source}`, type: "source", position: { x: 0, y: i * (HEIGHT + 16) }, ...size, style: { pointerEvents: "all" }, data: { label: stageWords(s.source), found: s.found, selected: s.selected } })),
    ...main.map((s, i) => stage(s, { x: ((i % FIRST_LINE) + 1) * STEP, y: middle + Math.floor(i / FIRST_LINE) * ROW }, false)),
    ...side.map((s, i) => stage(s, { x: (i + 1) * STEP, y: middle + 2 * ROW }, true)),
  ]
  const arrow = { type: MarkerType.ArrowClosed }
  const working = new Set(board.agents.map((a) => a.stage))
  const line = (id: string, source: string, target: string, passed: number | null, busy: boolean, rest: Partial<FlowEdge> = {}): FlowEdge => ({ id, source, target, type: "flow", data: { passed, working: busy }, ...rest })
  const edges: FlowEdge[] = [
    ...sources.map((s) => line(`from:${s.source}`, `source:${s.source}`, main[0]!.stage, null, board.sourcing === "sourcing" && board.run?.status === "running")),
    ...main.slice(1).map((s, i) => line(`to:${s.stage}`, main[i]!.stage, s.stage, s.reached, working.has(s.stage), { markerEnd: arrow })),
    // One dashed line to each side state: a job can leave from any stage, which would be too many lines to read.
    ...side.map((s, i) => line(`aside:${s.stage}`, main[FIRST_LINE + i]!.stage, s.stage, null, false, { sourceHandle: "aside", style: { strokeDasharray: "4 4" } })),
  ]
  return { nodes, edges }
}
