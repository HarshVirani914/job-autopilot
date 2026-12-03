// The keys and passwords in the Keychain, as stored or missing and nothing more: a value typed
// here goes to the Keychain and is never shown again. Rotating the pipeline token says the Hermes
// gateway must restart once.

import { Confirm } from "@/components/confirm"
import { useState } from "react"
import { KeyRoundIcon, RefreshCwIcon, Trash2Icon } from "lucide-react"

import { control, type SecretView } from "@/api"
import { NoticeAlert, errorText, type Notice } from "@/components/frame"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { usePoll } from "@/lib/use-poll"

export function SecretsPage() {
  const status = usePoll(control.secretsStatus, 0)
  const [notice, setNotice] = useState<Notice>(null)
  if (!status.data) return status.error ? <NoticeAlert notice={{ tone: "error", title: "Could not read the Keychain", text: status.error }} /> : <Skeleton className="h-64" />
  const done = async (title: string, work: () => Promise<{ message: string }>) => {
    try {
      const r = await work()
      setNotice({ tone: "info", title, text: r.message })
      await status.refresh()
    } catch (e) {
      setNotice({ tone: "error", title: "Nothing changed", text: errorText(e) })
    }
  }
  return (
    <div className="flex flex-col gap-4">
      <NoticeAlert notice={notice} />
      <p className="text-sm text-muted-foreground">These live in your macOS Keychain, not in Otium's settings or any file. This page can store or forget one but never show it.</p>
      <ul className="flex flex-col divide-y divide-border border-y">
        {status.data.secrets.map((s) => (
          <SecretRow key={s.id} secret={s} onStore={(v) => done(`${s.label} stored`, () => control.setSecret(s.id, v))} onForget={() => done(`${s.label} forgotten`, () => control.deleteSecret(s.id))} onRotate={() => done("New pipeline token made", () => control.rotateSecret(s.id))} />
        ))}
      </ul>
    </div>
  )
}

function SecretRow({ secret, onStore, onForget, onRotate }: { secret: SecretView; onStore: (value: string) => Promise<void>; onForget: () => Promise<void>; onRotate: () => Promise<void> }) {
  const [value, setValue] = useState("")
  const [busy, setBusy] = useState(false)
  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    try {
      await work()
      setValue("")
    } finally {
      setBusy(false)
    }
  }
  return (
    <li className="grid gap-x-8 gap-y-3 py-4 md:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]">
      <div className="flex flex-col gap-1">
        <span className="flex items-center gap-2 text-sm font-medium">
          {secret.label}
          <Badge variant={secret.status === "stored" ? "secondary" : "outline"}>{secret.status}</Badge>
        </span>
        <p className="text-xs/5 text-muted-foreground">{secret.about}</p>
      </div>
      <div className="flex min-w-0 flex-wrap items-start gap-2">
        {secret.typed ? (
          <form
            className="flex w-full min-w-0 flex-wrap gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              if (value.trim()) void run(() => onStore(value))
            }}
          >
            <Input type="password" autoComplete="off" aria-label={`${secret.label}, hidden`} placeholder={secret.status === "stored" ? "Type a new one to replace it" : "Paste it here"} value={value} onChange={(e) => setValue(e.target.value)} className="min-w-48 max-w-sm flex-1" />
            <Button type="submit" disabled={busy || !value.trim()}>
              {busy ? <Spinner data-icon="inline-start" /> : <KeyRoundIcon data-icon="inline-start" />}
              Store
            </Button>
          </form>
        ) : null}
        {secret.rotatable ? (
          <Button type="button" variant="outline" disabled={busy} onClick={() => void run(onRotate)}>
            <RefreshCwIcon data-icon="inline-start" />
            Rotate
          </Button>
        ) : null}
        {secret.status === "stored" && secret.id !== "vault-key" ? (
          <Confirm title={`Forget the ${secret.label.toLowerCase()}?`} about="It is removed from your Keychain." confirm="Forget" onConfirm={() => void run(onForget)}>
            <Button type="button" variant="ghost" disabled={busy}>
              <Trash2Icon data-icon="inline-start" />
              Forget
            </Button>
          </Confirm>
        ) : null}
      </div>
    </li>
  )
}
