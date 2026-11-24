# Dashboard: shadcn registries to draw from

The review UI (`web/`) is shadcn with the `base-nova` style on Base UI and Tailwind v4. The
shadcn MCP server is configured in `.mcp.json` (root, runs in `web/`); in a new Claude Code
session it can search, view and add items from any registry below. Without it, the CLI does
the same from `web/`:

```bash
npx shadcn@latest search @creance -q timeline
```

```bash
npx shadcn@latest view @creance/run-timeline
```

The public index lists 593 registries (https://ui.shadcn.com/r/registries.json, checked
2026-11-24). These fit a calm, dense tool for one person supervising an agent's night. Items
come in as editable source: take the ones that match a page, then restyle them to one set of
tokens instead of mixing several registries' looks.

| Page | Need | Candidates |
| --- | --- | --- |
| Tonight (start, watch, stop a run) | live run steps, agent state, a running clock | `@creance/run-timeline`, `@creance/agent-run-layout`, `@creance/status-badge`, `@creance/steps`, `@creance/tool-call-header` |
| Needs you | one decision per job, the agent handing back | `@creance/agent-handoff-banner`, `@creance/approval-prompt`, `@ikada/inline-confirm`, `@ikada/banner` |
| Pipeline board | jobs by state | `@kibo-ui/kanban`; or a table: `@dentil/data-table` with `@dentil/data-table-filter` (Linear-style filters, URL state) |
| Job detail | facts, history, CV and letter side by side | `@dentil/description-list`, `@dentil/object-timeline`, `@dentil/sheets`, `@ikada/page-header`, `@ikada/copy-id` |
| History and numbers | nights over time, funnel from found to submitted | `@dashboardcn/kpi-card`, `@dashboardcn/funnel-chart`, `@dashboardcn/activity-heatmap`, `@dashboardcn/bar-list`, `@creance/sparkline` |
| Everywhere | jump anywhere, empty states, shortcuts | `@ikada/command-palette` or `@creance/command-menu`, `@ikada/empty-state`, `@creance/keyboard-hint`, `@ikada/kbd` |

Registries, in order of fit:

- `@creance`: components for supervising AI agents (run timelines, tool calls, approvals,
  handoffs), light and dark. Closest to what the dashboard is.
- `@ikada`: calm, dense dashboard components on Base UI and Tailwind v4 with OKLCH tokens,
  toasts with undo. Matches the stack; a good source for the base look.
- `@dentil`: dashboard primitives, mainly the server-driven TanStack data table with a
  Linear-style filter bar, promise-based modals and sheets.
- `@dashboardcn`: KPI cards, funnels, heatmaps, ranked lists for the history page.
- `@keyline-ui`: dense, work-heavy interfaces on Base UI (app shell, toolbars,
  inspectors); a strong visual identity, so better as reference than as source.
- `@kibo-ui`: the kanban board.
- Also checked: `@data-table-filters` (openstatus), `@niko-table`, `@ilinxa`
  (detail panel, filter panel), `@minidev`, `@dashboardblocks`, `@evilcharts`, `@bklit`.
