// Settings, Agent: how to start nights from inside the agent app you already use. The dashboard's own
// Start button needs none of this. Setup is one command, `otium init agents`, which installs Otium
// with each agent's own commands; the rest is what to say to the agent and what to do for other apps.

import type { ComponentType, ReactNode, SVGProps } from "react"
import { PlugIcon } from "lucide-react"

import type { SettingsView } from "@/api"
import { AntigravityMark, ClaudeCodeMark, CodexMark, CursorMark, OpenCodeMark } from "@/components/agent-icons"
import { Badge } from "@/components/ui/badge"

type Mark = ComponentType<SVGProps<SVGSVGElement>>

const APPS: { name: string; kind?: "claude" | "codex" | "antigravity"; mark: Mark; how: string }[] = [
  { name: "Claude Code", kind: "claude", mark: ClaudeCodeMark, how: "Installs a plugin. Claude Code asks for the pipeline token once and keeps it in your system's secure store." },
  { name: "Codex", kind: "codex", mark: CodexMark, how: "Installs the skills and adds both servers with codex mcp add. Setup then shows you one line for config.toml (the token's variable)." },
  { name: "Antigravity CLI", kind: "antigravity", mark: AntigravityMark, how: "Installs a plugin built for this Mac. You start the night from it and stay at the keyboard: it asks before it uses its own tools." },
  { name: "OpenCode", mark: OpenCodeMark, how: "Installs the skills. Setup then shows the entry to paste into your opencode.json, with the token as an environment variable." },
]

function Code({ children }: { children: ReactNode }) {
  return <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">{children}</code>
}

/** Where to connect an agent, and what to say to it, for the agents the user runs themselves. */
export function OwnAgent({ agent }: { agent: SettingsView["agent"] }) {
  const pipe = agent.pipelineUrl ?? "http://127.0.0.1:8930/mcp"
  const browser = agent.browserUrl ?? "http://127.0.0.1:8932/mcp"
  const installed = (kind?: string) => (kind ? agent.choices.find((c) => c.kind === kind)?.installed : undefined)
  return (
    <section className="flex flex-col gap-4" aria-labelledby="own-agent">
      <div className="flex flex-col gap-1">
        <h3 id="own-agent" className="font-medium">Start nights from your own agent (optional)</h3>
        <p className="text-muted-foreground">
          Pressing Start on this dashboard is enough. This is for when you would rather open an agent you already use and ask it to run the night. It shows up here like any other night, with that agent's name on it.
        </p>
      </div>

      <ol className="flex flex-col gap-4">
        <li className="flex flex-col gap-2">
          <p><span className="font-medium">1. Install Otium into your agents.</span> In a terminal, run <Code>otium init agents</Code>. It finds the agents on this Mac and sets up the ones you pick, using each agent's own commands, so you can see and undo them:</p>
          <ul className="flex flex-col gap-2">
            {APPS.map(({ name, kind, mark: AppMark, how }) => {
              const here = installed(kind)
              return (
                <li key={name} className="flex gap-3 rounded-lg border p-3">
                  <AppMark className="mt-0.5 size-5 shrink-0 text-foreground" />
                  <div className="flex min-w-0 flex-col gap-1">
                    <span className="flex items-center gap-2 font-medium">
                      {name}
                      {here === false ? <Badge variant="outline">Not on this Mac</Badge> : null}
                    </span>
                    <span className="text-xs text-muted-foreground">{how}</span>
                  </div>
                </li>
              )
            })}
            <li className="flex gap-3 rounded-lg border p-3">
              <span className="mt-0.5 flex shrink-0 items-center gap-1 text-foreground">
                <CursorMark className="size-5" />
                <PlugIcon className="size-5" />
              </span>
              <div className="flex min-w-0 flex-col gap-1">
                <span className="font-medium">Cursor, Claude Desktop and any other MCP app</span>
                <span className="text-xs text-muted-foreground">
                  Add two servers in the app's own MCP settings: the pipeline <Code>{pipe}</Code> with the header <Code>Authorization: Bearer &lt;token&gt;</Code>, and the browser <Code>{browser}</Code>.{" "}
                  {agent.tokenFile ? (
                    <>The token is in <Code>{agent.tokenFile}</Code> and stays the same while the on-demand stack is installed.</>
                  ) : (
                    <>This stack makes a new token at every start, so run <Code>otium on-demand install</Code> to keep one token you can paste once.</>
                  )}
                </span>
              </div>
            </li>
          </ul>
        </li>
        <li>
          <p><span className="font-medium">2. Keep the services running.</span> Use Start in the menu bar or the sidebar, or run <Code>otium start</Code>.</p>
        </li>
        <li>
          <p><span className="font-medium">3. Ask the agent.</span> Open it and say <Code>Start tonight's dry run with Otium.</Code> It reads how from the pipeline and follows it. The first run is always a dry run: it stops before every Submit, so nothing is sent.</p>
        </li>
      </ol>
      <p className="text-xs text-muted-foreground">Check the setup any time with <Code>otium doctor</Code>: its Agent section confirms the services answer and the agent sees them.</p>
    </section>
  )
}
