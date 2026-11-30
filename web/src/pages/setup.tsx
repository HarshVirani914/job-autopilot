// The first-run checklist on Run: what is still missing before a run can do its job,
// each with the page or command that fixes it. It disappears once everything is in place.

import { CheckCircle2Icon, CircleDashedIcon } from "lucide-react"

import { control, type TonightView } from "@/api"
import { Frame, Well } from "@/components/frame"
import { usePoll } from "@/lib/use-poll"

type Step = { key: string; done: boolean; title: string; fix: { text: string; href?: string; command?: string } }

export function SetupChecklist({ boards }: { boards: TonightView["boards"] }) {
  const settings = usePoll(control.settings, 30_000)
  const s = settings.data
  if (!s) return null
  const loggedOut = boards.filter((b) => b.status !== "logged-in" || b.stale)
  const steps: Step[] = [
    { key: "model", done: Boolean(s.model.api) && s.model.models.length > 0, title: "A model for the agent to use", fix: { text: "Set the endpoint, key and models", href: "#settings/model" } },
    { key: "mail", done: s.mail.provider !== "none", title: "A mailbox for confirmations and replies", fix: { text: "Connect a mailbox", href: "#settings/mailbox" } },
    { key: "agent", done: s.agent.choices.some((c) => c.kind === s.agent.kind && c.installed), title: `The agent that does the work (${s.agent.label})`, fix: { text: "Pick an installed agent", href: "#settings/agent" } },
    { key: "search", done: s.search.titles.en.length + s.search.titles.de.length > 0, title: "Job titles to search for", fix: { text: "Add the titles you want", href: "#settings/search" } },
    { key: "boards", done: boards.length > 0 && loggedOut.length === 0, title: "Signed in to the job boards", fix: { text: loggedOut.length ? `Sign in to ${loggedOut.map((b) => b.site).join(", ")}` : "Sign in once", command: "otium login" } },
  ]
  const left = steps.filter((x) => !x.done)
  if (left.length === 0) return null
  return (
    <Frame title="Get ready" aside={<span className="font-mono text-xs">{steps.length - left.length} of {steps.length} done</span>}>
      <Well>
        <ol className="flex flex-col gap-3">
          {steps.map((x) => (
            <li key={x.key} className="flex items-start gap-3 text-sm">
              {x.done ? <CheckCircle2Icon aria-label="Done" className="mt-0.5 size-4 shrink-0 text-success" /> : <CircleDashedIcon aria-label="To do" className="mt-0.5 size-4 shrink-0 text-warning" />}
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className={x.done ? "text-muted-foreground" : "font-medium"}>{x.title}</span>
                {x.done ? null : x.fix.command ? (
                  <span className="text-muted-foreground">
                    {x.fix.text}: run <code className="font-mono text-foreground">{x.fix.command}</code> in a terminal.
                  </span>
                ) : (
                  <a href={x.fix.href} className="text-muted-foreground underline hover:text-foreground">
                    {x.fix.text}
                  </a>
                )}
              </span>
            </li>
          ))}
        </ol>
      </Well>
    </Frame>
  )
}
