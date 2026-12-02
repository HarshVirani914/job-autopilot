// Sources: what the newest run of the new core read, gave and failed on, and every source with
// its switch. Which boards and searches exist is set under Settings.

import { NoticeAlert, PageHeader } from "@/components/frame"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { core } from "@/core/api"
import { Searches } from "@/core/searches"
import { Shares } from "@/core/shares"
import { SourceList } from "@/core/source-list"
import { stageWords } from "@/core/words"
import { usePoll } from "@/lib/use-poll"

export function SourcesPage() {
  const board = usePoll(core.board, 5000)
  const status = usePoll(core.status, 5000)
  const sources = board.data?.sources ?? []
  const sourcing = status.data?.sourcing
  const error = board.error ?? status.error

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title="Sources">Where runs read their postings, what each source gave and what failed.</PageHeader>
        <Button variant="outline" render={<a href="#settings/boards" />}>Edit boards and searches</Button>
      </div>
      {error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the sources", text: error }} /> : null}
      {!status.data && !error ? <Skeleton className="h-48" /> : null}
      {status.data && !sourcing ? (
        <Empty className="flex-none border">
          <EmptyHeader>
            <EmptyTitle>Nothing read yet</EmptyTitle>
            <EmptyDescription>Start a run on <a href="#workflow">Live run</a>; every run reads its sources fresh.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : null}
      {sourcing ? (
        <>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {(
              [
                ["Sources read", `${sourcing.read} of ${sourcing.sources}`],
                ["Postings found", sourcing.found],
                ["Already known", sourcing.known],
                ["Selected", sourcing.selected],
              ] as const
            ).map(([name, value]) => (
              <div key={name} className="rounded-lg border bg-card p-3">
                <dt className="text-xs text-muted-foreground">{name}</dt>
                <dd className="font-mono text-xl tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          <p className="text-sm text-muted-foreground">
            Reading: {stageWords(sourcing.state).toLowerCase()}. {sourcing.filtered} filtered out, {sourcing.merged} merged as the same job, {sourcing.leftOut} ranked below the batch.
            {sourcing.error ? ` ${sourcing.error}` : ""}
          </p>
        </>
      ) : null}
      {sources.length > 0 ? (
        <div className="overflow-x-auto rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Source</TableHead>
                <TableHead className="text-right">Found</TableHead>
                <TableHead className="text-right">Selected</TableHead>
                <TableHead className="w-1/3 pr-4">Share of the batch</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {sources.map((s) => {
                const batch = sources.reduce((n, x) => n + x.selected, 0)
                const share = batch === 0 ? 0 : Math.round((s.selected / batch) * 100)
                return (
                  <TableRow key={s.source}>
                    <TableCell className="pl-4 font-medium">{stageWords(s.source)}</TableCell>
                    <TableCell className="text-right font-mono">{s.found}</TableCell>
                    <TableCell className="text-right font-mono">{s.selected}</TableCell>
                    <TableCell className="pr-4">
                      <span className="flex items-center gap-2">
                        <span aria-hidden className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                          <span className="block h-full bg-info" style={{ width: `${share}%` }} />
                        </span>
                        <span className="w-10 text-right font-mono text-xs">{share}%</span>
                      </span>
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </div>
      ) : null}
      {sourcing && sourcing.errors.length > 0 ? (
        <section className="flex flex-col gap-2 rounded-lg border border-warning p-3 text-sm">
          <h2 className="font-medium">Boards that could not be read</h2>
          <ul className="flex flex-col gap-1">
            {sourcing.errors.map((e) => (
              <li key={`${e.system}:${e.board}`} className="break-words">
                <span className="font-medium">{stageWords(e.system)} {e.board}</span>
                <span className="text-muted-foreground">: {e.error}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <Shares />
      <Searches />
      <SourceList />
    </div>
  )
}
