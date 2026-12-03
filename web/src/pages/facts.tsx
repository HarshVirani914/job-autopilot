// Profile and stories: the facts every application is written from, as the new core keeps
// them. Owns the list, the import and the export; one fact is edited in core/facts.

import { useState } from "react"
import { DownloadIcon, UploadIcon } from "lucide-react"

import { Confirm } from "@/components/confirm"
import { NoticeAlert, PageHeader, errorText, type Notice } from "@/components/frame"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { core } from "@/core/api"
import { Fact } from "@/core/facts"
import { usePoll } from "@/lib/use-poll"

const nameOf = (path: string) => (path.startsWith("stories/") ? path.slice("stories/".length).replace(/\.yml$/, "") : "Profile")

export function FactsPage() {
  const list = usePoll(core.facts, 10000)
  const [picked, setPicked] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice>(null)
  /** Raised after an import, which may have moved the open fact on. */
  const [read, setRead] = useState(0)
  const facts = list.data?.facts ?? []
  const open = facts.find((f) => f.path === picked) ?? facts[0]

  const act = async (key: string, work: () => Promise<string>) => {
    setBusy(key)
    setNotice(null)
    try {
      setNotice({ tone: "info", title: "Done", text: await work() })
      await list.refresh()
    } catch (error) {
      setNotice({ tone: "error", title: "That did not work", text: errorText(error) })
    } finally {
      setBusy(null)
    }
  }
  const bring = () =>
    act("import", async () => {
      const { added, unchanged } = await core.importFacts()
      setRead((n) => n + 1)
      return `${added.length} taken in, ${unchanged} already the same. No file was changed.`
    })
  const write = () =>
    act("export", async () => {
      const { folder, written, backups } = await core.exportFacts()
      return written.length === 0 ? `Your files in ${folder} already say the same.` : `${written.length} written into ${folder}${backups.length ? `; ${backups.length} replaced files kept beside them` : ""}.`
    })

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <PageHeader title="Profile and stories">The facts every CV, letter and answer is written from. Only you change them; each change you approve is a version.</PageHeader>
        <div className="flex gap-2">
          <Button variant="outline" disabled={busy !== null} onClick={() => void bring()}>
            {busy === "import" ? <Spinner data-icon="inline-start" /> : <DownloadIcon data-icon="inline-start" />}
            Import from my files
          </Button>
          {facts.length > 0 ? (
            <Confirm title="Write the approved versions over your files?" about="Each file that is replaced is kept beside it." confirm="Export" onConfirm={() => void write()}>
              <Button variant="outline" disabled={busy !== null}>
                {busy === "export" ? <Spinner data-icon="inline-start" /> : <UploadIcon data-icon="inline-start" />}
                Export to my files
              </Button>
            </Confirm>
          ) : null}
        </div>
      </div>
      <NoticeAlert notice={notice ?? (list.error ? { tone: "error", title: "Could not load your facts", text: list.error } : null)} />
      {!list.data && !list.error ? <Skeleton className="h-96" /> : null}
      {list.data && !open ? (
        <Empty className="flex-none border">
          <EmptyHeader>
            <EmptyTitle>Nothing imported yet</EmptyTitle>
            <EmptyDescription>Until you import, runs read the profile and story cards straight from your files.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : null}
      {open ? (
        <div className="grid min-w-0 gap-6 lg:grid-cols-[16rem_minmax(0,1fr)]">
          <nav aria-label="Facts" className="flex flex-col gap-1">
            {facts.map((f) => (
              <Button key={f.path} variant={f.path === open.path ? "secondary" : "ghost"} aria-current={f.path === open.path} className="h-auto w-full flex-col items-start gap-0.5 py-2 text-left" onClick={() => setPicked(f.path)}>
                <span className="max-w-full truncate">{nameOf(f.path)}</span>
                <span className="flex items-center gap-1.5 text-xs font-normal text-muted-foreground">
                  version {f.version}
                  {f.fileDiffers ? <Badge variant="outline">File differs</Badge> : null}
                </span>
              </Button>
            ))}
          </nav>
          <Fact key={`${open.path}:${read}`} path={open.path} onChanged={list.refresh} />
        </div>
      ) : null}
    </div>
  )
}
