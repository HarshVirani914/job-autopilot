// Adding a company board on the Sources page: paste an address, see what the board gives,
// and only then add it.

import { useState, type FormEvent } from "react"

import { core, type BoardPreview } from "@/core/api"
import { NoticeAlert, errorText, type Notice } from "@/components/frame"
import { PostingLink } from "@/core/posting-link"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"

export function AddBoard({ onAdded }: { onAdded: () => Promise<unknown> }) {
  const [url, setUrl] = useState("")
  const [company, setCompany] = useState("")
  const [preview, setPreview] = useState<BoardPreview | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice>(null)

  const run = async (title: string, work: () => Promise<void>) => {
    setBusy(true)
    try {
      setNotice(null)
      await work()
    } catch (error) {
      setNotice({ tone: "error", title, text: errorText(error) })
    } finally {
      setBusy(false)
    }
  }
  const test = (event: FormEvent) => {
    event.preventDefault()
    setPreview(null)
    void run("The board was not read", async () => setPreview(await core.previewBoard(url)))
  }
  const add = () =>
    void run("The board was not added", async () => {
      await core.addBoard(url, company)
      setNotice({ tone: "info", title: "Board added", text: `${preview?.source} is read from the next run on.` })
      setPreview(null)
      setUrl("")
      setCompany("")
      await onAdded()
    })

  return (
    <Card>
      <CardHeader>
        <CardTitle>Add a company board</CardTitle>
        <CardDescription>Paste a career page or the address of a company's job board. It is read once and shown to you before anything is saved.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <form onSubmit={test} className="flex flex-wrap gap-2">
          <Input aria-label="Address of the board" placeholder="https://boards.greenhouse.io/company" required value={url} onChange={(e) => { setUrl(e.target.value); setPreview(null) }} className="min-w-0 flex-1" />
          <Button type="submit" size="sm" variant="outline" disabled={busy}>Test the address</Button>
        </form>
        <NoticeAlert notice={notice} />
        {preview ? (
          <div className="flex flex-col gap-2 rounded-lg border p-3 text-sm">
            <p className="font-medium break-all">{preview.source}: {preview.postings} {preview.postings === 1 ? "posting" : "postings"}</p>
            <ul className="flex flex-col gap-1">
              {preview.sample.map((p) => (
                <li key={p.url} className="break-words">
                  <span className="font-medium">{p.title}</span> <span className="text-muted-foreground">{p.location}</span> <PostingLink url={p.url} className="text-xs" />
                </li>
              ))}
            </ul>
            {preview.listed ? (
              <p className="text-muted-foreground">This board is already listed.</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                <Input aria-label="Company name" placeholder="Company name (optional)" value={company} onChange={(e) => setCompany(e.target.value)} className="max-w-xs" />
                <Button size="sm" disabled={busy} onClick={add}>Add this board</Button>
              </div>
            )}
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}
