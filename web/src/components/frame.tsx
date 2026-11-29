// The dashboard's two surfaces, after the registries' look (coss, kibo-ui): a Frame is a
// titled panel on --card; a Well is the inset surface inside it that holds the content.

import type { ComponentProps, ReactNode } from "react"
import { CircleCheckIcon, OctagonXIcon } from "lucide-react"

import { cn } from "@/lib/utils"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"

export function Frame({
  title,
  aside,
  children,
  className,
  id,
}: {
  title: ReactNode
  aside?: ReactNode
  children: ReactNode
  className?: string
  id?: string
}) {
  return (
    <section id={id} className={cn("flex min-w-0 flex-col gap-1 rounded-xl border bg-card p-1.5", className)}>
      <header className="flex min-h-9 items-center justify-between gap-3 px-2.5 text-sm">
        <h2 className="shrink-0 font-medium">{title}</h2>
        {aside ? <div className="flex min-w-0 items-center gap-2 text-muted-foreground">{aside}</div> : null}
      </header>
      {children}
    </section>
  )
}

export function Well({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("rounded-lg border bg-well p-4", className)} {...props} />
}

/** The title and one line of what a page is for. */
export function PageHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="flex flex-col gap-1">
      <h1 className="text-2xl font-semibold text-balance">{title}</h1>
      {children ? <p className="max-w-prose text-sm text-muted-foreground">{children}</p> : null}
    </header>
  )
}

export type Notice = { tone: "info" | "error"; title: string; text: string } | null

export function NoticeAlert({ notice }: { notice: Notice }) {
  if (!notice) return null
  return (
    <Alert className="notice-enter" variant={notice.tone === "error" ? "destructive" : "default"} role={notice.tone === "error" ? "alert" : "status"}>
      {notice.tone === "error" ? <OctagonXIcon /> : <CircleCheckIcon />}
      <AlertTitle>{notice.title}</AlertTitle>
      <AlertDescription>{notice.text}</AlertDescription>
    </Alert>
  )
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** "23:04" today, or "Mon 23:04" on another day. */
export function clock(iso: string | null | undefined): string {
  if (!iso) return ""
  const d = new Date(iso)
  const same = d.toDateString() === new Date().toDateString()
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  return same ? time : `${d.toLocaleDateString([], { weekday: "short" })} ${time}`
}
