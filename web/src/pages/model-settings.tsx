// Settings, Model: the endpoint the agent's model calls go to, the models to use and the key.
// Load the endpoint's own list of models, test one with a real call, then save. The key is write
// only: it goes to the Keychain and the page never shows it again.

import { useEffect, useState } from "react"
import { CheckCircle2Icon, DownloadIcon, SaveIcon, ZapIcon } from "lucide-react"

import { control, type SettingsView } from "@/api"
import { Frame, NoticeAlert, Well, errorText, type Notice } from "@/components/frame"
import { RestartNotice } from "@/components/restart-notice"
import { TagInput } from "@/components/tag-input"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { usePoll } from "@/lib/use-poll"

function sameServer(a: string | null, b: string): boolean {
  try {
    return a !== null && new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

export function ModelPage() {
  const settings = usePoll(control.settings, 0)
  const secrets = usePoll(control.secrets, 0)
  const s = settings.data
  if (!s) return settings.error ? <NoticeAlert notice={{ tone: "error", title: "Could not load the settings", text: settings.error }} /> : <Skeleton className="h-96" />
  return <ModelForm s={s} keyStored={secrets.data?.modelKey ?? false} refresh={async () => void (await Promise.all([settings.refresh(), secrets.refresh()]))} />
}

function ModelForm({ s, keyStored, refresh }: { s: SettingsView; keyStored: boolean; refresh: () => Promise<void> }) {
  const [api, setApi] = useState(s.model.api ?? "")
  const [key, setKey] = useState("")
  const [main, setMain] = useState(s.model.models[0] ?? "")
  const [fallbacks, setFallbacks] = useState(s.model.models.slice(1))
  const [vision, setVision] = useState(s.model.visionModels[0] ?? "")
  const [available, setAvailable] = useState<string[]>([])
  const [busy, setBusy] = useState<"list" | "test" | "save" | null>(null)
  const [result, setResult] = useState<Notice>(null)
  const [saved, setSaved] = useState(false)
  const [context, setContext] = useState<string | null>(null)

  // The stored values load once; typing is never overwritten by a refresh.
  useEffect(() => {
    setContext(null)
  }, [api, main])

  const run = async (kind: "list" | "test" | "save", fn: () => Promise<void>) => {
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

  const load = () =>
    run("list", async () => {
      const r = await control.listModels(api, key || undefined)
      if (!r.ok) return setResult({ tone: "error", title: "The endpoint did not list its models", text: `${r.error ?? "No answer."} You can still type a model name.` })
      setAvailable(r.models)
      setResult({ tone: "info", title: `${r.models.length} models found`, text: "Pick from the suggestions in the boxes below." })
    })

  const test = () =>
    run("test", async () => {
      const r = await control.testModel(api, main, key || undefined)
      if (!r.ok) return setResult({ tone: "error", title: `${main} did not answer`, text: r.error ?? "No answer." })
      setContext(r.warning)
      setResult({ tone: "info", title: `${main} answered in ${((r.ms ?? 0) / 1000).toFixed(1)} s`, text: "The endpoint, the key and the model name all work." })
    })

  const save = () =>
    run("save", async () => {
      const moved = !key && keyStored && !sameServer(s.model.api, api)
      await control.saveModel({ api, models: [main, ...fallbacks.filter((m) => m !== main)], visionModels: vision ? [vision] : [], ...(key ? { key } : {}) })
      setKey("")
      setSaved(true)
      setResult({
        tone: "info",
        title: "Saved",
        text: moved ? "The key stored for the old endpoint was removed, so it is never sent to this one. Paste the key for this endpoint and save again." : "The model settings are written to autopilot.env.",
      })
      await refresh()
    })

  const needsHermes = s.agent.kind !== "hermes"
  const ready = /^https?:\/\//.test(api) && main.trim() !== ""
  return (
    <form
      className="flex max-w-3xl flex-col gap-5"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      {needsHermes ? (
        <p className="text-sm text-muted-foreground">
          Your agent is {s.agent.label}, which uses the model of your own account. These settings only matter if you also start nights in Hermes.
        </p>
      ) : null}
      <Frame title="Endpoint" aside={<span className="font-mono text-xs">{s.model.api ? "set" : "not set"}</span>}>
        <Well>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="model-api">Base URL</FieldLabel>
              <Input id="model-api" type="url" inputMode="url" placeholder="https://openrouter.ai/api/v1  or  http://localhost:11434/v1" value={api} onChange={(e) => setApi(e.target.value)} />
              <FieldDescription>Any OpenAI-compatible server: your own, OpenRouter, a provider's API or a local one (Ollama, LM Studio, llama.cpp). The part before /chat/completions.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="model-key">API key</FieldLabel>
              <div className="flex gap-2">
                <Input id="model-key" type="password" autoComplete="off" placeholder={keyStored ? "Saved in the Keychain; type to replace it" : "Paste the key; a local server needs none"} value={key} onChange={(e) => setKey(e.target.value)} />
                {keyStored && !key ? (
                  <span className="flex shrink-0 items-center gap-1.5 text-sm text-muted-foreground">
                    <CheckCircle2Icon className="size-4 text-success" aria-hidden />
                    Stored
                  </span>
                ) : null}
              </div>
              <FieldDescription>Goes to the macOS Keychain and is never shown again. The agent itself never sees it.</FieldDescription>
            </Field>
            <div>
              <Button type="button" variant="outline" disabled={busy !== null || !/^https?:\/\//.test(api)} onClick={() => void load()}>
                {busy === "list" ? <Spinner data-icon="inline-start" /> : <DownloadIcon data-icon="inline-start" />}
                Load the endpoint's models
              </Button>
            </div>
          </FieldGroup>
        </Well>
      </Frame>

      <Frame title="Models">
        <Well>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="model-main">Main model</FieldLabel>
              <Input id="model-main" list="model-main-list" placeholder="the model that reads pages and fills forms" value={main} onChange={(e) => setMain(e.target.value)} />
              <datalist id="model-main-list">{available.map((m) => <option key={m} value={m} />)}</datalist>
              <FieldDescription>Reads job pages and fills the forms. Best quality you can afford.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="model-fallbacks">Fallbacks</FieldLabel>
              <TagInput id="model-fallbacks" value={fallbacks} onChange={setFallbacks} suggestions={available} placeholder="Add a model and press Enter" />
              <FieldDescription>Tried in this order when the main model fails or is busy. Optional.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="model-vision">Screenshot model</FieldLabel>
              <Input id="model-vision" list="model-vision-list" placeholder="none: screenshots are not read" value={vision} onChange={(e) => setVision(e.target.value)} />
              <datalist id="model-vision-list">{available.map((m) => <option key={m} value={m} />)}</datalist>
              <FieldDescription>Must accept images. Used when a page can only be understood by looking at it.</FieldDescription>
            </Field>
          </FieldGroup>
        </Well>
      </Frame>

      <NoticeAlert notice={result} />
      {context ? <NoticeAlert notice={{ tone: "error", title: "This server's context is too small for a night", text: context }} /> : null}
      {saved ? <RestartNotice /> : null}

      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={busy !== null || !ready} onClick={() => void test()}>
          {busy === "test" ? <Spinner data-icon="inline-start" /> : <ZapIcon data-icon="inline-start" />}
          Test {main || "the model"}
        </Button>
        <Button type="submit" disabled={busy !== null || !ready}>
          {busy === "save" ? <Spinner data-icon="inline-start" /> : <SaveIcon data-icon="inline-start" />}
          Save
        </Button>
      </div>
    </form>
  )
}
