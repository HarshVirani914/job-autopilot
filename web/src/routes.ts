// The dashboard's pages as the sidebar shows them. The address's hash is a route id, so a
// link or a reload keeps the page; the review UI's older hashes still lead to the page that
// now holds them. One route is one screen: no page splits itself into tabs.

export type Route = { id: string; view: "tonight" | "needs-you" | "pipeline" | "library" | "history" | "settings"; tab?: string; label: string; group: string }

export const ROUTES: Route[] = [
  { id: "tonight", view: "tonight", label: "Tonight", group: "Night" },
  { id: "needs-you", view: "needs-you", label: "Needs you", group: "Night" },
  { id: "pipeline", view: "pipeline", label: "Pipeline", group: "Jobs" },
  { id: "approve", view: "library", tab: "queued", label: "Held for approval", group: "Jobs" },
  { id: "history", view: "history", tab: "nights", label: "Nights", group: "Past nights" },
  { id: "documents", view: "history", tab: "documents", label: "Documents", group: "Past nights" },
  { id: "replies", view: "history", tab: "replies", label: "Employer replies", group: "Past nights" },
  { id: "answers", view: "library", tab: "answers", label: "Answers", group: "Your facts" },
  { id: "library-text", view: "library", tab: "provisional", label: "New library text", group: "Your facts" },
  { id: "model", view: "settings", tab: "model", label: "Model", group: "Settings" },
  { id: "mailbox", view: "settings", tab: "mailbox", label: "Mailbox", group: "Settings" },
  { id: "agent", view: "settings", tab: "agent", label: "Agent", group: "Settings" },
  { id: "search", view: "settings", tab: "search", label: "Search", group: "Settings" },
  { id: "limits", view: "settings", tab: "limits", label: "Limits", group: "Settings" },
  { id: "notifications", view: "settings", tab: "notifications", label: "Notifications", group: "Settings" },
  { id: "vault", view: "settings", tab: "vault", label: "Portal accounts", group: "Settings" },
]

const OLD_IDS: Record<string, string> = {
  summary: "history",
  queued: "approve",
  provisional: "library-text",
  library: "approve",
  settings: "search",
  connections: "agent",
}

/** The route a hash names; an unknown or empty hash opens Tonight. */
export function routeFromHash(hash: string): Route {
  const id = hash.replace(/^#\/?/, "")
  if (id.startsWith("job=")) return ROUTES[1]!
  return ROUTES.find((r) => r.id === (OLD_IDS[id] ?? id)) ?? ROUTES[0]!
}

/** The sidebar's sections, in order; the first three are open lists, the rest fold. */
export const GROUPS: { label: string; fold: boolean }[] = [
  { label: "Night", fold: false },
  { label: "Jobs", fold: false },
  { label: "Past nights", fold: true },
  { label: "Your facts", fold: true },
  { label: "Settings", fold: true },
]
