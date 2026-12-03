// The dashboard's navigation: open sections for the run and the jobs, folding sections
// (with sub-menus) for what is past, what the agent knows and the settings, and a status line
// at the foot that says whether the services answer and what the run is doing.

import { BookOpenTextIcon, BotIcon, BriefcaseIcon, ChevronRightIcon, HistoryIcon, InboxIcon, MoonStarIcon, RadarIcon, SlidersHorizontalIcon, WorkflowIcon, type LucideIcon } from "lucide-react"

import type { LiveStatus } from "@/api"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarRail,
} from "@/components/ui/sidebar"
import { GROUPS, ROUTES, type Route } from "@/routes"
import { PHASE_WORDS } from "@/pages/tonight"

const ICONS: Record<string, LucideIcon> = {
  workflow: WorkflowIcon,
  "needs-you": InboxIcon,
  agents: BotIcon,
  sources: RadarIcon,
  applications: BriefcaseIcon,
  "Current pipeline": HistoryIcon,
  "Profile and documents": BookOpenTextIcon,
  Settings: SlidersHorizontalIcon,
}

export function AppSidebar({ route, needsYou, status, unreachable }: { route: Route; needsYou: number; status: LiveStatus | null; unreachable: boolean }) {
  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <a href="#workflow" className="flex items-center gap-2.5 px-2 py-1.5">
          <svg aria-hidden viewBox="0 0 256 256" className="size-5 shrink-0">
            <path fill="#ff4d1f" d="M12.02 145.77A116 116 0 1 1 243.98 145.77ZM12.54 159.15H243.46A116 116 0 0 1 236.83 188.15H19.17A116 116 0 0 1 12.54 159.15ZM25.09 201.54H230.91A116 116 0 0 1 215.77 223.85H40.23A116 116 0 0 1 25.09 201.54Z" />
          </svg>
          <span className="text-sm font-semibold group-data-[collapsible=icon]:hidden">Otium</span>
        </a>
      </SidebarHeader>
      <SidebarContent>
        {GROUPS.filter((g) => !g.fold && g.label !== "Settings").map((g) => (
          <SidebarGroup key={g.label}>
            <SidebarGroupLabel>{g.label}</SidebarGroupLabel>
            <SidebarMenu>
              {ROUTES.filter((r) => r.group === g.label).map((r) => {
                const Icon = ICONS[r.id] ?? MoonStarIcon
                return (
                  <SidebarMenuItem key={r.id}>
                    <SidebarMenuButton isActive={r.id === route.id} tooltip={r.label} render={<a href={`#${r.id}`} aria-current={r.id === route.id ? "page" : undefined} />}>
                      <Icon />
                      <span>{r.label}</span>
                    </SidebarMenuButton>
                    {r.id === "needs-you" && needsYou > 0 ? <SidebarMenuBadge className="bg-warning text-warning-foreground">{needsYou}</SidebarMenuBadge> : null}
                  </SidebarMenuItem>
                )
              })}
            </SidebarMenu>
          </SidebarGroup>
        ))}
        <SidebarGroup>
          <SidebarGroupLabel>More</SidebarGroupLabel>
          <SidebarMenu>
            {GROUPS.filter((g) => g.fold).map((g) => {
              const Icon = ICONS[g.label] ?? HistoryIcon
              const items = ROUTES.filter((r) => r.group === g.label)
              const open = route.group === g.label
              return (
                <Collapsible key={`${g.label}:${open}`} defaultOpen={open} render={<SidebarMenuItem />}>
                  <CollapsibleTrigger render={<SidebarMenuButton tooltip={g.label} />} className="group/fold">
                    <Icon />
                    <span>{g.label}</span>
                    <ChevronRightIcon className="ml-auto transition-transform group-data-[panel-open]/fold:rotate-90" />
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <SidebarMenuSub>
                      {items.map((r) => (
                        <SidebarMenuSubItem key={r.id}>
                          <SidebarMenuSubButton isActive={r.id === route.id} render={<a href={`#${r.id}`} aria-current={r.id === route.id ? "page" : undefined} />}>
                            <span>{r.label}</span>
                          </SidebarMenuSubButton>
                        </SidebarMenuSubItem>
                      ))}
                    </SidebarMenuSub>
                  </CollapsibleContent>
                </Collapsible>
              )
            })}
          </SidebarMenu>
        </SidebarGroup>
        <SidebarGroup className="mt-auto">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton isActive={route.view === "settings" && route.tab === "agent"} tooltip="Agent" render={<a href="#settings/agent" />}>
                <BotIcon />
                <span>Agent</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarMenuItem>
              <SidebarMenuButton isActive={route.view === "settings" && route.tab !== "agent"} tooltip="Settings" render={<a href="#settings" aria-current={route.view === "settings" ? "page" : undefined} />}>
                <SlidersHorizontalIcon />
                <span>Settings</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <ServicesLine status={status} unreachable={unreachable} />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  )
}

/** Whether the services answer, and what the run is doing; stopping them is otium stop or the menu bar item. */
function ServicesLine({ status, unreachable }: { status: LiveStatus | null; unreachable: boolean }) {
  const run = status?.run
  const state = unreachable ? "Services not answering" : !status ? "Checking the services" : run?.status === "running" ? `Run in progress: ${(PHASE_WORDS[run.phase] ?? run.phase).toLowerCase()}` : "Services running, no night"
  const tone = unreachable ? "bg-destructive" : !status ? "bg-muted-foreground" : run?.status === "running" ? "bg-primary animate-pulse motion-reduce:animate-none" : "bg-success"
  return (
    <div className="flex flex-col gap-1 rounded-md border bg-card px-2.5 py-2 text-xs group-data-[collapsible=icon]:hidden" role="status">
      <span className="flex items-center gap-2 font-medium">
        <span aria-hidden className={`size-2 shrink-0 rounded-full ${tone}`} />
        {state}
      </span>
      <span className="text-muted-foreground">Stop everything: <span className="font-mono">otium stop</span> or the menu bar item.</span>
    </div>
  )
}
