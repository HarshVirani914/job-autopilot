// Hooks and small pieces the morning review's views share.

import { useCallback, useEffect, useState, type ReactNode } from "react"
import { CircleCheckIcon, ExternalLinkIcon, OctagonXIcon, type LucideIcon } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"

export type Notice = { tone: "info" | "error"; title: string; text: string } | null

/** Loads `fn` once and on reload(); keeps the last data while reloading. */
export function useLoad<T>(fn: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const reload = useCallback(async () => {
    try {
      setData(await fn())
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [fn])
  useEffect(() => {
    void reload()
  }, [reload])
  return { data, error, reload }
}

/** Runs one action at a time, with its outcome as a notice. */
export function useAction(reload: () => Promise<void>) {
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  const run = async (key: string, fn: () => Promise<Notice>) => {
    setBusy(key)
    try {
      setNotice(await fn())
    } catch (e) {
      setNotice({ tone: "error", title: "That did not work", text: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(null)
      await reload()
    }
  }
  return { busy, notice, run }
}

export function NoticeAlert({ notice }: { notice: Notice }) {
  if (!notice) return null
  return (
    <Alert variant={notice.tone === "error" ? "destructive" : "default"}>
      {notice.tone === "error" ? <OctagonXIcon /> : <CircleCheckIcon />}
      <AlertTitle>{notice.title}</AlertTitle>
      <AlertDescription>{notice.text}</AlertDescription>
    </Alert>
  )
}

export function LoadState({ error, loading }: { error: string | null; loading: boolean }) {
  if (error)
    return (
      <Alert variant="destructive">
        <OctagonXIcon />
        <AlertTitle>Could not load this view</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    )
  if (loading)
    return (
      <div className="flex flex-col gap-4" aria-busy>
        <Skeleton className="h-32 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
    )
  return null
}

export function Nothing({ icon: Icon, title, text }: { icon: LucideIcon; title: string; text: string }) {
  return (
    <Empty className="flex-none border">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Icon />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{text}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}

export function Section({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="flex items-center gap-2 text-sm font-medium">
        {title}
        {count !== undefined ? <Badge variant="outline">{count}</Badge> : null}
      </h2>
      {children}
    </section>
  )
}

export const name = (j: { company: string | null; title: string | null; id: string }) => [j.company, j.title].filter(Boolean).join(", ") || j.id

export const when = (iso: string | null) => {
  if (!iso) return ""
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
}

export function ExternalLink({ href }: { href: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="flex min-w-0 items-center gap-1 text-muted-foreground hover:text-foreground">
      <ExternalLinkIcon className="size-3.5 shrink-0" aria-hidden />
      <span className="truncate">{href}</span>
    </a>
  )
}
