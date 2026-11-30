// The settings' change history: which setting changed, from what to what, when, and by whom
// (the dashboard, the command line, or the first-start import).

import { control } from "@/api"
import { NoticeAlert } from "@/components/frame"
import { Skeleton } from "@/components/ui/skeleton"
import { usePoll } from "@/lib/use-poll"

const BY: Record<string, string> = { dashboard: "dashboard", cli: "command line", import: "import of your old files", test: "test" }

function show(value: unknown): string {
  if (value === null || value === undefined || value === "") return "none"
  if (typeof value === "boolean") return value ? "on" : "off"
  const text = Array.isArray(value) ? (value.length === 0 ? "none" : value.join(", ")) : typeof value === "object" ? JSON.stringify(value) : String(value)
  return text.length > 90 ? `${text.slice(0, 87)}...` : text
}

export function ChangesPage() {
  const history = usePoll(control.settingsHistory, 0)
  if (!history.data) return history.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the changes", text: history.error }} /> : <Skeleton className="h-48" />
  if (history.data.entries.length === 0) return <p className="text-sm text-muted-foreground">Nothing has been changed yet. Every change you save here, or with otium settings, is listed with its old value.</p>
  return (
    <ul className="flex flex-col divide-y divide-border border-y text-sm">
      {history.data.entries.map((e) => (
        <li key={e.id} className="flex flex-col gap-1 py-3">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4">
            <span className="font-medium">{e.label}</span>
            <time dateTime={e.at} className="text-xs text-muted-foreground" title={e.at}>
              {new Date(e.at).toLocaleString()} · {BY[e.by] ?? e.by}
            </time>
          </div>
          <span className="min-w-0 break-words text-muted-foreground">
            <span className="line-through decoration-muted-foreground/50">{e.from === null ? "default" : show(e.from)}</span> <span aria-hidden>→</span> <span className="text-foreground">{show(e.to)}</span>
          </span>
        </li>
      ))}
    </ul>
  )
}
