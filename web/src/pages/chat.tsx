// The dashboard chat (v2): drive the autopilot by talking to an agent that has the pipeline's
// and the browser's tools. It runs in an agent on this Mac (Claude Code, Gemini CLI, Codex,
// Hermes) on the user's own login, or a model with an API key set on Settings, or LISA
// through the stack. A turn runs on in the review server when this page closes; coming back
// shows it, and the conversation, from the server.

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useChat } from "@ai-sdk/react"
import { DefaultChatTransport, type DynamicToolUIPart, type UIMessage } from "ai"
import { BotIcon, CheckIcon, ChevronsUpDownIcon, KeyRoundIcon, LaptopIcon, MessageSquarePlusIcon } from "lucide-react"

import { chat, type AgentKind, type ApiProvider, type ChatChoice, type ChatTarget } from "@/api"
import { NoticeAlert, errorText, type Notice } from "@/components/frame"
import { Conversation, ConversationContent, ConversationEmptyState, ConversationScrollButton } from "@/components/ai-elements/conversation"
import { Message, MessageContent, MessageResponse } from "@/components/ai-elements/message"
import {
  ModelSelector,
  ModelSelectorContent,
  ModelSelectorEmpty,
  ModelSelectorGroup,
  ModelSelectorInput,
  ModelSelectorItem,
  ModelSelectorList,
  ModelSelectorName,
  ModelSelectorTrigger,
} from "@/components/ai-elements/model-selector"
import { PromptInput, PromptInputBody, PromptInputFooter, PromptInputSubmit, PromptInputTextarea, PromptInputTools, type PromptInputMessage } from "@/components/ai-elements/prompt-input"
import { Reasoning, ReasoningContent, ReasoningTrigger } from "@/components/ai-elements/reasoning"
import { Shimmer } from "@/components/ai-elements/shimmer"
import { Suggestion, Suggestions } from "@/components/ai-elements/suggestion"
import { Tool, ToolContent, ToolHeader, ToolInput, ToolOutput } from "@/components/ai-elements/tool"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"

const SUGGESTIONS = ["How did last night go?", "What needs me right now?", "Which jobs wait for my approval?", "Start a dry run now"]
const POLL_MS = 2000

export function ChatPage() {
  const [choices, setChoices] = useState<ChatChoice[] | null>(null)
  const [target, setTarget] = useState<ChatTarget | null>(null)
  const [elsewhere, setElsewhere] = useState<UIMessage | null>(null)
  const [running, setRunning] = useState(false)
  const [notice, setNotice] = useState<Notice>(null)
  const [picking, setPicking] = useState(false)
  // The transport reads the target when a message goes out, not when the page was drawn.
  const targetRef = useRef<ChatTarget | null>(null)
  targetRef.current = target

  const transport = useMemo(
    () =>
      new DefaultChatTransport<UIMessage>({
        api: "/api/chat",
        // The server keeps the conversation: only the new message and where it goes are sent.
        prepareSendMessagesRequest: ({ messages }) => ({ body: { message: messages[messages.length - 1], target: targetRef.current } }),
      }),
    [],
  )
  const { messages, setMessages, sendMessage, status, stop, error, clearError } = useChat({ id: "dashboard", transport })

  // A turn that was already running when the page opened (sent before, or from another tab):
  // its answer so far is read from the server until it is done.
  const load = useCallback(async () => {
    const view = await chat.view()
    setMessages(view.messages)
    setTarget((t) => t ?? view.target)
    setElsewhere(view.partial)
    setRunning(view.busy)
    return view.busy
  }, [setMessages])

  useEffect(() => {
    load().catch((e: unknown) => setNotice({ tone: "error", title: "Could not load the chat", text: errorText(e) }))
    chat
      .options()
      .then((o) => setChoices(o.choices))
      .catch((e: unknown) => setNotice({ tone: "error", title: "Could not list the agents and models", text: errorText(e) }))
  }, [load])

  useEffect(() => {
    if (!running || status === "submitted" || status === "streaming") return
    const timer = window.setInterval(() => void load().catch(() => {}), POLL_MS)
    return () => window.clearInterval(timer)
  }, [running, status, load])

  const busy = status === "submitted" || status === "streaming" || running
  const send = (text: string) => {
    if (!text.trim() || busy || !target) return
    clearError()
    void sendMessage({ text: text.trim() })
  }
  const onSubmit = (message: PromptInputMessage) => send(message.text)

  const stopTurn = async () => {
    try {
      await chat.stop()
    } finally {
      await stop()
      await load().catch(() => {})
    }
  }

  const newChat = async () => {
    try {
      const view = await chat.reset()
      setMessages(view.messages)
      setElsewhere(null)
      clearError()
    } catch (e) {
      setNotice({ tone: "error", title: "Could not start a new chat", text: errorText(e) })
    }
  }

  // Once a turn sent from here ends, the server's copy is the one kept.
  const wasStreaming = useRef(false)
  useEffect(() => {
    const now = status === "submitted" || status === "streaming"
    if (wasStreaming.current && !now) window.setTimeout(() => void load().catch(() => {}), 300)
    wasStreaming.current = now
  }, [status, load])

  const shown = elsewhere && running && status === "ready" ? [...messages, elsewhere] : messages
  const last = shown[shown.length - 1]

  return (
    <div className="flex min-h-[calc(100dvh-4rem)] flex-col gap-5 md:min-h-[calc(100dvh-8rem)]">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h1 className="text-2xl font-semibold">Chat</h1>
          <p className="max-w-prose text-sm text-muted-foreground">
            Ask about the nights, or tell the autopilot what to do. The agent has the pipeline's and the browser's tools, nothing else.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => void newChat()} disabled={busy || messages.length === 0}>
          <MessageSquarePlusIcon data-icon="inline-start" />
          New chat
        </Button>
      </header>

      <NoticeAlert notice={notice} />

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border bg-card">
        <Conversation className="min-h-80">
          <ConversationContent>
            {shown.length === 0 ? (
              <ConversationEmptyState icon={<BotIcon className="size-6" />} title="Nothing asked yet" description="Pick an agent or a model below, then ask." />
            ) : (
              shown.map((m) => <ChatMessage key={m.id} message={m} streaming={busy && m === last && m.role === "assistant"} />)
            )}
            {status === "submitted" ? <Shimmer className="text-sm">Starting the agent…</Shimmer> : null}
            {error ? <p className="text-sm text-destructive" role="alert">{error.message}</p> : null}
          </ConversationContent>
          <ConversationScrollButton />
        </Conversation>

        <div className="flex flex-col gap-3 border-t p-3">
          {shown.length === 0 ? (
            <Suggestions>
              {SUGGESTIONS.map((s) => (
                <Suggestion key={s} suggestion={s} onClick={send} disabled={busy || !target} />
              ))}
            </Suggestions>
          ) : null}
          <PromptInput onSubmit={onSubmit}>
            <PromptInputBody>
              <PromptInputTextarea placeholder={running && status === "ready" ? "The agent is still answering…" : "Ask, or tell it what to do"} disabled={busy} />
            </PromptInputBody>
            <PromptInputFooter>
              <PromptInputTools>
                <TargetPicker choices={choices} target={target} open={picking} onOpenChange={setPicking} onPick={(t) => { setTarget(t); setPicking(false) }} disabled={busy} />
              </PromptInputTools>
              <PromptInputSubmit status={busy ? "streaming" : "ready"} onStop={() => void stopTurn()} disabled={!busy && !target} />
            </PromptInputFooter>
          </PromptInput>
        </div>
      </div>
    </div>
  )
}

function ChatMessage({ message, streaming }: { message: UIMessage; streaming: boolean }) {
  return (
    <Message from={message.role}>
      <MessageContent>
        {message.parts.map((part, i) => {
          const key = `${message.id}-${i}`
          if (part.type === "text") {
            return message.role === "assistant" ? <MessageResponse key={key}>{part.text}</MessageResponse> : <p key={key} className="whitespace-pre-wrap">{part.text}</p>
          }
          if (part.type === "reasoning") {
            return (
              <Reasoning key={key} isStreaming={streaming && i === message.parts.length - 1}>
                <ReasoningTrigger />
                <ReasoningContent>{part.text}</ReasoningContent>
              </Reasoning>
            )
          }
          if (part.type === "dynamic-tool") return <ToolCall key={key} part={part} />
          if (part.type.startsWith("tool-")) return <ToolCall key={key} part={{ ...(part as unknown as DynamicToolUIPart), toolName: part.type.slice(5) }} />
          return null
        })}
      </MessageContent>
    </Message>
  )
}

function ToolCall({ part }: { part: DynamicToolUIPart }) {
  return (
    <Tool>
      <ToolHeader type="dynamic-tool" toolName={part.toolName} state={part.state} />
      <ToolContent>
        <ToolInput input={part.input} />
        <ToolOutput output={part.state === "output-available" ? part.output : undefined} errorText={part.state === "output-error" ? part.errorText : undefined} />
      </ToolContent>
    </Tool>
  )
}

function targetLabel(choices: ChatChoice[] | null, t: ChatTarget | null): string {
  if (!t) return "Choose"
  const id = t.via === "local" ? t.agent : t.provider
  const choice = choices?.find((c) => c.via === t.via && c.id === id)
  const name = choice?.label ?? id
  const model = t.model ? (choice?.models.find((m) => m.id === t.model)?.label ?? t.model) : null
  return model ? `${name} · ${model}` : name
}

function same(a: ChatTarget | null, b: ChatTarget): boolean {
  if (!a || a.via !== b.via || (a.model ?? "") !== (b.model ?? "")) return false
  return a.via === "local" ? b.via === "local" && a.agent === b.agent : b.via === "api" && a.provider === b.provider
}

function TargetPicker({
  choices,
  target,
  open,
  onOpenChange,
  onPick,
  disabled,
}: {
  choices: ChatChoice[] | null
  target: ChatTarget | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onPick: (t: ChatTarget) => void
  disabled: boolean
}) {
  const local = choices?.filter((c) => c.via === "local") ?? []
  const api = choices?.filter((c) => c.via === "api") ?? []
  const item = (c: ChatChoice, t: ChatTarget, label: string) => (
    <ModelSelectorItem key={`${c.id}:${t.model ?? ""}`} value={`${c.label} ${label}`} disabled={!c.ready} onSelect={() => onPick(t)}>
      <ModelSelectorName>
        {c.label}
        <span className="text-muted-foreground"> · {label}</span>
      </ModelSelectorName>
      {same(target, t) ? <CheckIcon className="ml-auto" /> : null}
    </ModelSelectorItem>
  )
  return (
    <ModelSelector open={open} onOpenChange={onOpenChange}>
      <ModelSelectorTrigger render={<Button variant="ghost" size="sm" disabled={disabled || !choices} />}>
        {choices ? (target?.via === "api" ? <KeyRoundIcon data-icon="inline-start" /> : <LaptopIcon data-icon="inline-start" />) : null}
        {choices ? targetLabel(choices, target) : <Skeleton className="h-4 w-24" />}
        <ChevronsUpDownIcon data-icon="inline-end" />
      </ModelSelectorTrigger>
      <ModelSelectorContent title="Agent or model">
        <ModelSelectorInput placeholder="Find an agent or model" />
        <ModelSelectorList>
          <ModelSelectorEmpty>Nothing matches.</ModelSelectorEmpty>
          <ModelSelectorGroup heading="On this Mac, with your own login">
            {local.flatMap((c) => c.models.map((m) => item(c, { via: "local", agent: c.id as AgentKind, model: m.id || null }, m.label)))}
            {local.filter((c) => !c.ready).length > 0 ? (
              <p className="px-2 py-1.5 text-xs text-muted-foreground">Greyed out: not installed on this Mac.</p>
            ) : null}
          </ModelSelectorGroup>
          <ModelSelectorGroup heading="With an API key">
            {api.flatMap((c) =>
              c.models.length > 0
                ? c.models.map((m) => item(c, { via: "api", provider: c.id as ApiProvider, model: m.id }, m.label))
                : [
                    <ModelSelectorItem key={c.id} value={c.label} disabled>
                      <ModelSelectorName>
                        {c.label}
                        <span className="text-muted-foreground"> · {c.note}</span>
                      </ModelSelectorName>
                    </ModelSelectorItem>,
                  ],
            )}
          </ModelSelectorGroup>
        </ModelSelectorList>
      </ModelSelectorContent>
    </ModelSelector>
  )
}
