// Documents: each drafted job of a run with the PDFs tailoring wrote.

import { useCallback, useState } from "react"
import { FileTextIcon } from "lucide-react"
import { documentUrl, morning, type DocumentsView } from "@/api"
import { Badge } from "@/components/ui/badge"
import { Button, buttonVariants } from "@/components/ui/button"
import { useLoad, LoadState, Nothing, name, when } from "@/morning/shared"

const STATE_LABEL: Record<string, string> = {
  selected: "waiting to be drafted",
  drafting: "drafting",
  drafted: "drafted",
  released: "ready to apply",
  queued: "queued for you",
  applying: "applying",
  "needs-you": "needs you",
  submitted: "submitted",
  failed: "failed",
  skipped: "skipped",
}

/** Read only: each drafted job of a run with the PDFs tailoring wrote, to open and look over. */
export function DocumentsPage() {
  const [run, setRun] = useState<string | undefined>(undefined)
  const load = useCallback(() => morning.documents(run), [run])
  const { data, error } = useLoad<DocumentsView>(load)
  const runId = data?.runId ?? null
  return (
    <div className="flex flex-col gap-6">
      {data && data.runs.length > 1 ? (
        <div className="flex flex-wrap gap-1" role="group" aria-label="Runs">
          {data.runs.slice(0, 7).map((r) => (
            <Button key={r.id} size="sm" variant={runId === r.id ? "secondary" : "ghost"} onClick={() => setRun(r.id)}>
              {when(r.startedAt)}
              {r.dryRun ? <Badge variant="outline">dry</Badge> : null}
              {r.applyOnly ? <Badge variant="outline">apply now</Badge> : null}
            </Button>
          ))}
        </div>
      ) : null}
      <LoadState error={error} loading={data === null} />
      {data && data.items.length === 0 ? (
        <Nothing icon={FileTextIcon} title="No documents yet" text="Each job's CV and cover letter show here once tailoring has drafted them." />
      ) : null}
      {data && runId && data.items.length > 0 ? (
        <ul className="flex flex-col divide-y rounded-lg border">
          {data.items.map((item) => (
            <li key={item.id} className="flex min-w-0 flex-col gap-2 p-3 text-sm sm:flex-row sm:items-start sm:justify-between">
              <div className="flex min-w-0 flex-col gap-1">
                <span className="font-medium">{name(item)}</span>
                <span className="flex flex-wrap items-center gap-2 text-muted-foreground">
                  <Badge variant={item.state === "failed" ? "destructive" : "secondary"}>{STATE_LABEL[item.state] ?? item.state}</Badge>
                  {item.score !== null ? <span>score {item.score.toFixed(2)}</span> : null}
                  {item.folder ? <span className="truncate font-mono text-xs">applications/{item.folder}</span> : <span>folder not found</span>}
                </span>
                {item.reason && item.state === "failed" ? <span className="text-muted-foreground">{item.reason}</span> : null}
              </div>
              <div className="flex shrink-0 flex-wrap gap-2">
                {item.files.length === 0 ? <span className="text-muted-foreground">No PDF yet</span> : null}
                {item.files.map((f) => (
                  <a
                    key={f.name}
                    className={buttonVariants({ variant: "outline", size: "sm" })}
                    href={documentUrl(runId, item.id, f.name)}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={`${f.name}, ${Math.round(f.bytes / 1024)} KB, ${when(f.modifiedAt)}`}
                  >
                    <FileTextIcon />
                    {f.label}
                  </a>
                ))}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
