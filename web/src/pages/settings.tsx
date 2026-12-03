// Settings: one page for everything a user may change, in sections down a list on the left. Each
// section saves to Otium's settings through a validated route, so a refused change saves nothing.
// Most sections are drawn from the settings' own definitions (settings-topics.tsx); the model
// and mailbox have pages of their own. Secrets are written to the Keychain and never shown again.

import { PageHeader } from "@/components/frame"
import { ChangesPage } from "@/pages/settings-changes"
import { SecretsPage } from "@/pages/settings-secrets"
import { TopicsForm } from "@/pages/settings-topics"
import { MailPage } from "@/pages/mail-settings"
import { ModelPage } from "@/pages/model-settings"
import { VaultPage } from "@/core/vault"
import { SETTINGS_SECTIONS } from "@/routes"
import { cn } from "cn"

export function SettingsPage({ tab }: { tab?: string }) {
  const kind = SETTINGS_SECTIONS.some((x) => x.id === tab) ? tab! : "search"
  const section = SETTINGS_SECTIONS.find((x) => x.id === kind)!
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Settings">Everything you can change, kept by Otium and checked before it is saved. A change to a run applies from the next run; what needs a restart says so.</PageHeader>
      <div className="grid gap-x-12 gap-y-6 lg:grid-cols-[13rem_minmax(0,1fr)]">
        <nav aria-label="Settings sections" className="flex gap-1 overflow-x-auto pb-1 lg:sticky lg:top-6 lg:flex-col lg:self-start lg:overflow-visible lg:pb-0">
          {SETTINGS_SECTIONS.map((x) => (
            <a
              key={x.id}
              href={`#settings/${x.id}`}
              aria-current={x.id === kind ? "page" : undefined}
              className={cn(
                "shrink-0 rounded-md px-2.5 py-1.5 text-sm whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring",
                x.id === kind && "bg-accent text-foreground",
              )}
            >
              {x.label}
            </a>
          ))}
        </nav>
        <div className="flex min-w-0 max-w-3xl flex-col gap-5">
          <div>
            <h2 className="text-lg font-semibold">{section.label}</h2>
            <p className="text-sm text-muted-foreground">{section.about}</p>
          </div>
          {section.topics ? <TopicsForm key={kind} topics={section.topics} /> : null}
          {kind === "model" ? <ModelPage /> : null}
          {kind === "mailbox" ? <MailPage /> : null}
          {kind === "vault" ? <VaultPage /> : null}
          {kind === "secrets" ? <SecretsPage /> : null}
          {kind === "changes" ? <ChangesPage /> : null}
        </div>
      </div>
    </div>
  )
}
