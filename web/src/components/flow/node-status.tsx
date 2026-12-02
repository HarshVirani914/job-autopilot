// A node's border while something is happening at it, after React Flow UI's
// node-status-indicator (MIT): a light running round it while an agent works there. The light
// stands still for who asked for less motion.

import type { ReactNode } from "react"

export function NodeStatus({ working, children }: { working: boolean; children: ReactNode }) {
  if (!working) return <>{children}</>
  return (
    <div className="relative h-full w-full overflow-hidden rounded-[10px] p-0.5">
      <span aria-hidden className="absolute top-1/2 left-1/2 aspect-square w-[150%] -translate-1/2">
        <span className="block size-full animate-spin rounded-full bg-[conic-gradient(var(--info)_0deg,transparent_300deg)] [animation-duration:2s] motion-reduce:animate-none motion-reduce:bg-info motion-reduce:bg-none" />
      </span>
      <div className="relative h-full w-full">{children}</div>
    </div>
  )
}
