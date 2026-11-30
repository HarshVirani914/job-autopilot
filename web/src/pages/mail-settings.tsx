// Settings, Mailbox: the mailbox the agent reads verification mails from, and the addresses it
// signs up to portals with. The mailbox password is not typed here: `otium init mail` stores it
// in the Keychain; this page shows whether one is stored and tests the sign-in.

import { useState } from "react"
import { CheckCircle2Icon, CircleDashedIcon, SaveIcon, ZapIcon } from "lucide-react"

import { control, type SettingsView } from "@/api"
import { Frame, NoticeAlert, Well, errorText, type Notice } from "@/components/frame"
import { RestartNotice } from "@/components/restart-notice"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { usePoll } from "@/lib/use-poll"

type Provider = "imap" | "mailflare" | "none"

export function MailPage() {
  const settings = usePoll(control.settings, 0)
  const secrets = usePoll(control.secrets, 0)
  const s = settings.data
  if (!s) return settings.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the settings", text: settings.error }} /> : <Skeleton className="h-96" />
  return <MailForm s={s} secrets={secrets.data} refresh={async () => void (await Promise.all([settings.refresh(), secrets.refresh()]))} />
}

function MailForm({ s, secrets, refresh }: { s: SettingsView; secrets: { imapPassword: boolean; mailflareKey: boolean } | null; refresh: () => Promise<void> }) {
  const m = s.mail
  const [provider, setProvider] = useState<Provider>(m.provider === "imap" || m.provider === "mailflare" ? m.provider : "none")
  const [host, setHost] = useState(m.imapHost ?? "")
  const [user, setUser] = useState(m.imapUser ?? "")
  const [port, setPort] = useState(String(m.imapPort))
  const [flare, setFlare] = useState(m.mailflareUrl ?? "")
  const [address, setAddress] = useState(m.address ?? "")
  const [reserve, setReserve] = useState(m.reserve ?? "")
  const [busy, setBusy] = useState<"test" | "save" | null>(null)
  const [result, setResult] = useState<Notice>(null)
  const [saved, setSaved] = useState(false)

  const stored = provider === "imap" ? secrets?.imapPassword : provider === "mailflare" ? secrets?.mailflareKey : null
  const run = async (kind: "test" | "save", fn: () => Promise<void>) => {
    setBusy(kind)
    setResult(null)
    try {
      await fn()
    } catch (e) {
      setResult({ tone: "error", title: kind === "save" ? "Nothing was saved" : "That did not work", text: errorText(e) })
    } finally {
      setBusy(null)
    }
  }
  const save = () =>
    run("save", async () => {
      const moved = stored && provider === m.provider && (provider === "imap" ? host.toLowerCase() !== (m.imapHost ?? "").toLowerCase() || user.toLowerCase() !== (m.imapUser ?? "").toLowerCase() || (Number(port) || 993) !== m.imapPort : flare !== (m.mailflareUrl ?? ""))
      await control.saveMail({
        provider,
        address: provider === "none" ? "" : address,
        reserve: provider === "none" ? "" : reserve,
        ...(provider === "imap" ? { imapHost: host, imapUser: user, imapPort: Number(port) || 993 } : {}),
        ...(provider === "mailflare" ? { mailflareUrl: flare } : {}),
      })
      setSaved(true)
      setResult({
        tone: "info",
        title: "Saved",
        text: moved ? "The stored password belonged to the old server and was removed, so it is never sent to the new one. Run otium init mail to store it again." : "The mailbox settings are written.",
      })
      await refresh()
    })
  const test = () =>
    run("test", async () => {
      const r = await control.testMail()
      setResult(r.ok ? { tone: "info", title: "Signed in", text: "The mailbox answers. No mail was opened." } : { tone: "error", title: "The mailbox did not sign in", text: r.error ?? "No answer." })
    })

  return (
    <form
      className="flex max-w-3xl flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <p className="max-w-prose text-sm text-muted-foreground">
        The agent makes accounts on company portals with an address of its own and reads their verification codes from your mailbox. It only reads, and only mail sent to that address.
      </p>
      <Frame title="Mailbox">
        <Well>
          <FieldGroup>
            <Field>
              <FieldLabel>Where the mail is read</FieldLabel>
              <ToggleGroup value={[provider]} onValueChange={(v: string[]) => v[0] && setProvider(v[0] as Provider)} variant="outline" aria-label="Mailbox" className="flex-wrap">
                <ToggleGroupItem value="imap">My mailbox (IMAP)</ToggleGroupItem>
                <ToggleGroupItem value="mailflare">Mailflare</ToggleGroupItem>
                <ToggleGroupItem value="none">None</ToggleGroupItem>
              </ToggleGroup>
              {provider === "none" ? <FieldDescription>No portal accounts are made. A job that needs one is left for you, and confirmation mails are not read.</FieldDescription> : null}
            </Field>
            {provider === "imap" ? (
              <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_6rem]">
                <Field>
                  <FieldLabel htmlFor="imap-host">IMAP server</FieldLabel>
                  <Input id="imap-host" placeholder="imap.gmail.com" value={host} onChange={(e) => setHost(e.target.value)} />
                </Field>
                <Field>
                  <FieldLabel htmlFor="imap-user">Login address</FieldLabel>
                  <Input id="imap-user" type="email" placeholder="you@example.com" value={user} onChange={(e) => setUser(e.target.value)} />
                </Field>
                <Field>
                  <FieldLabel htmlFor="imap-port">Port</FieldLabel>
                  <Input id="imap-port" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} />
                </Field>
              </div>
            ) : null}
            {provider === "mailflare" ? (
              <Field>
                <FieldLabel htmlFor="flare-url">Mailflare MCP address</FieldLabel>
                <Input id="flare-url" type="url" placeholder="https://mailflare.example.workers.dev/mcp" value={flare} onChange={(e) => setFlare(e.target.value)} />
              </Field>
            ) : null}
            {provider !== "none" ? (
              <>
                <Field>
                  <FieldLabel htmlFor="mail-address">Address the agent signs up with</FieldLabel>
                  <Input id="mail-address" type="email" placeholder="jobs@example.com" value={address} onChange={(e) => setAddress(e.target.value)} />
                  <FieldDescription>An address that arrives in the mailbox above, such as a plus address (you+jobs@gmail.com) or one on your own domain.</FieldDescription>
                </Field>
                <Field>
                  <FieldLabel htmlFor="mail-reserve">Reserve address (optional)</FieldLabel>
                  <Input id="mail-reserve" type="email" placeholder="a second address" value={reserve} onChange={(e) => setReserve(e.target.value)} />
                  <FieldDescription>Used for a portal that has already seen the first address. It must differ from it.</FieldDescription>
                </Field>
                <p className="flex items-start gap-2 text-sm text-muted-foreground">
                  {stored ? <CheckCircle2Icon className="mt-0.5 size-4 shrink-0 text-success" aria-hidden /> : <CircleDashedIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />}
                  <span>
                    {stored ? (provider === "imap" ? "The mailbox password is stored in the Keychain." : "The Mailflare key is stored in the Keychain.") : `No ${provider === "imap" ? "mailbox password" : "Mailflare key"} is stored yet.`} To {stored ? "change" : "set"} it, run{" "}
                    <code className="font-mono text-foreground">otium init mail</code> in a terminal.
                  </span>
                </p>
              </>
            ) : null}
          </FieldGroup>
        </Well>
      </Frame>

      <NoticeAlert notice={result} />
      {saved ? <RestartNotice /> : null}

      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={busy !== null || provider === "none" || !saved && (m.provider !== provider)} onClick={() => void test()}>
          {busy === "test" ? <Spinner data-icon="inline-start" /> : <ZapIcon data-icon="inline-start" />}
          Test the saved mailbox
        </Button>
        <Button type="submit" disabled={busy !== null}>
          {busy === "save" ? <Spinner data-icon="inline-start" /> : <SaveIcon data-icon="inline-start" />}
          Save
        </Button>
      </div>
    </form>
  )
}
