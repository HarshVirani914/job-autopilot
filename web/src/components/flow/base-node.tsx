// The frame of a node on a graph, after React Flow UI's base-node (MIT): a card that rings on
// hover. Owns only the frame; what a node says is the caller's.

import type { ComponentProps } from "react"

import { cn } from "@/lib/utils"

export function BaseNode({ className, ...props }: ComponentProps<"button">) {
  return (
    <button
      type="button"
      className={cn(
        "relative flex h-full w-full cursor-pointer flex-col justify-center gap-0.5 rounded-lg border bg-card px-3 text-left text-card-foreground hover:ring-1 hover:ring-ring focus-visible:outline-2 focus-visible:outline-ring",
        className,
      )}
      {...props}
    />
  )
}
