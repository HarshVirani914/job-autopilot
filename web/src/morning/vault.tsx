// The vault's accounts and logins; nothing here ever holds a secret.

import { useEffect, useState } from "react"
import { CheckIcon, CopyIcon, EyeIcon, EyeOffIcon, ExternalLinkIcon, KeyRoundIcon, PencilIcon } from "lucide-react"
import { morning, type VaultAccounts, type VaultLogin, type VaultView } from "@/api"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useLoad, LoadState, Nothing } from "@/morning/shared"

/** How long a shown password stays on screen. */
const SHOW_MS = 30_000

export function VaultPage() {
  const { data, error, reload } = useLoad<VaultAccounts>(morning.vaultAccounts)
  const [editing, setEditing] = useState<{ site: string; email: string; password: string; again: string } | null>(null)
  const [saved, setSaved] = useState<string | null>(null)
  const cli = useLoad<VaultView>(morning.vault)
  // The passwords on screen, by site; Show all fills it for every account.
  const [shown, setShown] = useState<Record<string, VaultLogin>>({})
  const anyShown = Object.keys(shown).length > 0
  const [copied, setCopied] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)

  // A shown password hides itself again after a while.
  useEffect(() => {
    if (!anyShown) return
    const timer = window.setTimeout(() => setShown({}), SHOW_MS)
    return () => window.clearTimeout(timer)
  }, [shown, anyShown])
  const showAll = async () => {
    if (!data) return
    const logins = await Promise.all(data.sites.map((s) => login(s.site)))
    setShown(Object.fromEntries(logins.filter((l): l is VaultLogin => l !== null).map((l) => [l.site, l])))
  }

  const login = async (site: string): Promise<VaultLogin | null> => {
    try {
      setFailure(null)
      return await morning.vaultLogin(site)
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e))
      return null
    }
  }
  const save = async () => {
    if (!editing) return
    if (editing.password !== editing.again) return setFailure("The two passwords differ.")
    try {
      setFailure(null)
      const res = await morning.vaultUpdate({ site: editing.site, email: editing.email, ...(editing.password ? { password: editing.password } : {}) })
      setEditing(null)
      setShown({})
      setSaved(`${res.site}: ${res.passwordChanged ? "email and password saved" : "email saved"}. The agent signs in with it from now on.`)
      await reload()
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e))
    }
  }
  const copy = async (key: string, text: string) => {
    await navigator.clipboard.writeText(text)
    setCopied(key)
    window.setTimeout(() => setCopied((c) => (c === key ? null : c)), 1500)
  }

  return (
    <div className="flex flex-col gap-4">
      <LoadState error={error} loading={data === null && error === null} />
      {failure ? (
        <Alert variant="destructive">
          <AlertTitle>Vault</AlertTitle>
          <AlertDescription>{failure}</AlertDescription>
        </Alert>
      ) : null}
      {saved ? (
        <Alert>
          <CheckIcon />
          <AlertTitle>Saved</AlertTitle>
          <AlertDescription>{saved}</AlertDescription>
        </Alert>
      ) : null}
      {editing ? (
        <Card>
          <CardHeader>
            <CardTitle>Change the login for {editing.site}</CardTitle>
            <CardDescription>
              Set what the account on the portal really uses. Leave the password empty to keep the stored one; change it here only
              after you changed it on the portal.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="vault-email">Email</FieldLabel>
                <Input id="vault-email" type="email" autoComplete="off" value={editing.email} onChange={(e) => setEditing({ ...editing, email: e.target.value })} />
              </Field>
              <Field>
                <FieldLabel htmlFor="vault-password">New password</FieldLabel>
                <Input id="vault-password" type="password" autoComplete="new-password" value={editing.password} onChange={(e) => setEditing({ ...editing, password: e.target.value })} />
                <FieldDescription>At least 8 characters, no spaces.</FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="vault-again">New password again</FieldLabel>
                <Input id="vault-again" type="password" autoComplete="new-password" value={editing.again} onChange={(e) => setEditing({ ...editing, again: e.target.value })} />
              </Field>
            </FieldGroup>
          </CardContent>
          <CardFooter className="gap-2">
            <Button onClick={() => void save()}>Save</Button>
            <Button variant="ghost" onClick={() => setEditing(null)}>
              Cancel
            </Button>
          </CardFooter>
        </Card>
      ) : null}
      {data ? (
        <Card>
          <CardHeader>
            <CardTitle>Portal accounts</CardTitle>
            <CardDescription>
              The accounts the agent made, with the email it signed up with. Show or copy a password to sign in yourself; a shown
              password hides again after {SHOW_MS / 1000} seconds.
              {data.fixed ? ` New sites sign up with your fixed password (${data.fixed.email}).` : " New sites get a generated password."}
            </CardDescription>
            {data.sites.length > 0 ? (
              <CardAction>
                <Button size="sm" variant="outline" onClick={() => (anyShown ? setShown({}) : void showAll())}>
                  {anyShown ? <EyeOffIcon data-icon="inline-start" /> : <EyeIcon data-icon="inline-start" />}
                  {anyShown ? "Hide all" : "Show all"}
                </Button>
              </CardAction>
            ) : null}
          </CardHeader>
          <CardContent>
            {data.sites.length === 0 ? (
              <Nothing icon={KeyRoundIcon} title="No accounts yet" text="Portal accounts the agent creates appear here." />
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Site</TableHead>
                    <TableHead>Email</TableHead>
                    <TableHead>Password</TableHead>
                    <TableHead>Created</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.sites.map((s) => {
                    const open = shown[s.site] ?? null
                    return (
                      <TableRow key={s.site}>
                        <TableCell className="font-medium">
                          <a className="inline-flex items-center gap-1 hover:underline" href={`https://${s.site}`} target="_blank" rel="noreferrer noopener">
                            {s.site}
                            <ExternalLinkIcon className="size-3" />
                          </a>
                          {s.confirmed ? null : (
                            <Badge variant="outline" className="ml-2">
                              not confirmed
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell>
                          <Button size="sm" variant="ghost" onClick={() => void copy(`email:${s.site}`, s.email)}>
                            {s.email}
                            {copied === `email:${s.site}` ? <CheckIcon data-icon="inline-end" /> : <CopyIcon data-icon="inline-end" />}
                          </Button>
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-1">
                            <code className="min-w-36 font-mono text-sm">{open ? open.password : "••••••••••••"}</code>
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label={open ? "Hide password" : "Show password"}
                              onClick={() =>
                                open
                                  ? setShown(({ [s.site]: _, ...rest }) => rest)
                                  : void login(s.site).then((l) => l && setShown((all) => ({ ...all, [l.site]: l })))
                              }
                            >
                              {open ? <EyeOffIcon /> : <EyeIcon />}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label="Change login"
                              onClick={() => {
                                setSaved(null)
                                setEditing({ site: s.site, email: s.email, password: "", again: "" })
                              }}
                            >
                              <PencilIcon />
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label="Copy password"
                              onClick={() => void login(s.site).then((l) => l && copy(`password:${s.site}`, l.password))}
                            >
                              {copied === `password:${s.site}` ? <CheckIcon /> : <CopyIcon />}
                            </Button>
                          </div>
                        </TableCell>
                        <TableCell className="text-muted-foreground">{new Date(s.created).toLocaleString()}</TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            )}
          </CardContent>
          {cli.data ? (
            <CardFooter className="text-sm text-muted-foreground">
              Also in a terminal: <code className="ml-1 font-mono">{cli.data.command}</code>
            </CardFooter>
          ) : null}
        </Card>
      ) : null}
    </div>
  )
}
