---
name: Job Autopilot
description: A night's run drawn as a line on a midnight-blue rail map.
colors:
  midnight-ground: "oklch(0.17 0.035 268)"
  sidebar-ground: "oklch(0.155 0.033 268)"
  graphite-frame: "oklch(0.215 0.04 268)"
  inset-well: "oklch(0.185 0.037 268)"
  popover-blue: "oklch(0.235 0.042 268)"
  secondary-blue: "oklch(0.27 0.04 268)"
  muted-blue: "oklch(0.255 0.038 268)"
  accent-blue: "oklch(0.28 0.045 268)"
  porcelain: "oklch(0.95 0.012 265)"
  porcelain-ink: "oklch(0.2 0.04 268)"
  mist: "oklch(0.74 0.035 265)"
  hairline: "oklch(1 0 0 / 9%)"
  input-hairline: "oklch(1 0 0 / 14%)"
  run-scarlet: "oklch(0.66 0.21 34)"
  submitted-green: "oklch(0.7 0.14 155)"
  needs-you-amber: "oklch(0.8 0.15 75)"
  amber-ink: "oklch(0.22 0.05 75)"
  applying-cobalt: "oklch(0.66 0.15 265)"
  failed-crimson: "oklch(0.6 0.2 2)"
typography:
  headline:
    fontFamily: "Geist Variable, ui-sans-serif, sans-serif"
    fontSize: "1.5rem"
    fontWeight: 600
    lineHeight: 1.33
  title:
    fontFamily: "Geist Variable, ui-sans-serif, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 500
    lineHeight: 1.43
  body:
    fontFamily: "Geist Variable, ui-sans-serif, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.43
  label:
    fontFamily: "Geist Variable, ui-sans-serif, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: 1.33
  figure:
    fontFamily: "Geist Mono Variable, ui-monospace, monospace"
    fontSize: "2.25rem"
    fontWeight: 500
    letterSpacing: "-0.025em"
    fontFeature: "tnum"
  figure-small:
    fontFamily: "Geist Mono Variable, ui-monospace, monospace"
    fontSize: "0.75rem"
    fontWeight: 400
    fontFeature: "tnum"
rounded:
  sm: "7.2px"
  md: "9.6px"
  lg: "12px"
  xl: "16.8px"
  pill: "31.2px"
spacing:
  frame-inset: "6px"
  frame-gap: "4px"
  well: "16px"
  section: "20px"
  page-mobile: "16px"
  page: "32px"
components:
  frame:
    backgroundColor: "{colors.graphite-frame}"
    rounded: "{rounded.xl}"
    padding: "6px"
  well:
    backgroundColor: "{colors.inset-well}"
    rounded: "{rounded.lg}"
    padding: "16px"
  button-primary:
    backgroundColor: "{colors.porcelain}"
    textColor: "{colors.porcelain-ink}"
    typography: "{typography.title}"
    rounded: "{rounded.lg}"
    height: "32px"
    padding: "0 10px"
  button-outline:
    backgroundColor: "{colors.input-hairline}"
    textColor: "{colors.porcelain}"
    rounded: "{rounded.lg}"
    height: "32px"
    padding: "0 10px"
  button-ghost:
    textColor: "{colors.mist}"
    rounded: "{rounded.lg}"
    height: "32px"
    padding: "0 10px"
  button-ghost-hover:
    backgroundColor: "{colors.muted-blue}"
    textColor: "{colors.porcelain}"
  button-stop:
    textColor: "{colors.failed-crimson}"
    rounded: "{rounded.lg}"
    height: "32px"
  badge-needs-you:
    backgroundColor: "{colors.needs-you-amber}"
    textColor: "{colors.amber-ink}"
    rounded: "{rounded.pill}"
    height: "20px"
    padding: "2px 8px"
  nav-item-active:
    backgroundColor: "{colors.popover-blue}"
    textColor: "{colors.porcelain}"
    rounded: "{rounded.lg}"
    height: "32px"
  input:
    backgroundColor: "{colors.input-hairline}"
    textColor: "{colors.porcelain}"
    rounded: "{rounded.lg}"
    height: "32px"
---

# Design System: Job Autopilot

## Overview

**Creative North Star: "The Night Line"**

A night is a line on a midnight-blue rail map. The run is one scarlet line through five stations (Discover, Select, Tailor, Apply, Report); each job branches off it at 45 degrees and ends at a terminus whose ink is its outcome. Everything else on the dashboard is quiet so that line can be read at a glance: graphite frames on a midnight ground, hairline borders, porcelain text, and colour only where it means a state.

The system is shadcn (base-nova style on Base UI) with every colour, the radius and the fonts held as CSS variables in `web/src/index.css`. Re-theming is done the shadcn way, by changing variable values (a preset, tweakcn, or by hand), never by hard-coding colours in components. The app is dark only: `:root` and `.dark` carry the same values.

Density is that of an operating tool: 14px body, compact 32px controls, figures in mono so they line up. The page refuses the stat-card-and-table admin template; numbers sit inside frames beside the things they count.

**Key Characteristics:**
- One scarlet run line; state inks green, amber, cobalt, crimson, used only for states.
- A Frame (titled graphite panel) always holds a Well (inset, darker surface).
- Geist for words, Geist Mono for every figure, time and duration.
- Flat surfaces separated by white hairlines, not shadows.
- Motion only on the line map and page changes, and none under reduced motion.

## Colors

A cold blue-black ladder of surfaces, one warm scarlet for the run, and four state inks.

### Primary
- **Run Scarlet** (`--line`): tonight's run on the line map, the current station, the brand ring in the nav, the History night lines, the input caret, and `--sidebar-primary`. It is never a state and never a button fill.

### Secondary (state inks)
- **Submitted Green** (`--success`): submitted jobs, their termini and counts.
- **Needs-you Amber** (`--warning`, text on it `--warning-foreground`): jobs waiting for the user and the Needs you count badge.
- **Applying Cobalt** (`--info`): the job being applied to now (dashed branch), the live spinner; it is also the focus ring (`--ring`) and the selection tint.
- **Failed Crimson** (`--destructive`): failed jobs, the Stop control, error alerts.

`--chart-1..5` repeat these inks (green, amber, cobalt, crimson, mist) so charts speak the same states.

### Neutral
- **Midnight Ground** (`--background`): the page. The nav rail sits a step darker (`--sidebar`).
- **Graphite Frame** (`--card`): Frames and Cards.
- **Inset Well** (`--well`): the surface inside a Frame, between ground and frame in lightness; open termini and station centres are filled with it.
- **Popover / Secondary / Muted / Accent** (`--popover`, `--secondary`, `--muted`, `--accent`): overlays, quiet fills, hovers and the selected nav item and night row.
- **Porcelain** (`--foreground`, also `--primary`): text, station rings, and the primary button fill.
- **Mist** (`--muted-foreground`): secondary text, unreached stations, waiting and held termini.
- **Hairline** (`--border`, white 9%; `--input`, white 14%): every border and the fill of inputs and outline buttons.

### Named Rules
**The One Line Rule.** Scarlet belongs to the run: its line, its current station, and the two small echoes of it (the brand ring and the caret). No state, button or surface is scarlet.

**The Ink Means State Rule.** Green, amber, cobalt and crimson appear only where they name a job's state, and each state keeps its ink on every page (map, lists, Pipeline columns, History counts).

**The Variables Only Rule.** Components use the semantic tokens (`bg-card`, `bg-well`, `text-warning`, `var(--line)`); no literal colour values outside `index.css`.

## Typography

**Display Font:** none; headlines use the body family.
**Body Font:** Geist Variable (with ui-sans-serif)
**Label/Mono Font:** Geist Mono Variable (with ui-monospace)

**Character:** A plain, technical pairing; Geist Mono carries every figure like a timetable, with tabular numerals on all mono text and tables.

### Hierarchy
- **Headline** (600, 24px): the page title; on Tonight it is the run's state as a sentence ("Applying, job 9 of 12").
- **Title** (500, 14px): Frame and Card titles.
- **Body** (400, 14px): lists, descriptions, notices; prose capped at `max-w-prose`.
- **Label** (400, 12px): legends and small notes in Mist.
- **Figure** (Geist Mono 500, 36px, tight tracking): the one big count or time in a Frame (submitted count, next night's time).
- **Figure small** (Geist Mono 400, 12px): meta lines, times, durations, Frame asides. On the map, station names are 15px and durations 13px mono.

### Named Rules
**The Timetable Rule.** Every number, clock time and duration is set in Geist Mono. A duration always carries its unit (45 s, 8 min, 1h 05m) so it never reads as a clock time.

## Layout

A left nav rail (240px, sticky, `--sidebar`) and a main column padded 32px (16px on phones). Below 768px the rail becomes one horizontally scrolling row of tabs above the page. Page sections stack with a 20px gap; Tonight puts a full-width line-map Frame first and three Frames in a row under it from 1024px, stacked below that. The line map itself shows from 768px; on phones the same content is a station list with durations and a row of outcome marks. The Pipeline board is a horizontal scroll of 224px columns, each a Frame.

## Elevation & Depth

Flat. Depth is tonal nesting: midnight ground, then the lighter graphite Frame, then the darker Well inside it, each edged by a white hairline. Only overlays (popover, menu, sheet, dialog) take shadcn's large shadow, because they float above the page.

### Named Rules
**The Nesting Rule.** Lift a surface by changing its tone and drawing a hairline, not by adding a shadow.

## Shapes

One radius variable (`--radius`, 12px) drives the scale: Frames and Cards at xl, Wells, buttons and inputs at lg, small hover targets at md, badges as pills. The line map draws in round caps and round joins: stations are rings, filled termini are dots, open termini are rings filled with the well, and a failed job ends at a buffer stop (a ring above a bar).

## Components

### Buttons
- **Shape:** lg radius, 32px tall (28px small), 14px medium text, Lucide icon leading.
- **Primary:** porcelain fill, near-black ink; used for the one main action (Start a live night, Done, Resume).
- **Outline:** input hairline fill and border; secondary actions (Start a dry night, Resolve).
- **Ghost:** Mist text, muted fill on hover; nav items and low actions (Remove, Turn off).
- **Stop:** outline with crimson text and a half-crimson border, set apart from other actions, always behind a confirm dialog.
- **Focus:** cobalt ring at 50%, 3px. Pressed buttons nudge down 1px.

### Chips
- **Count badge:** amber pill with amber ink for the Needs you count, in the nav and on its Frame.
- **Status badges:** shadcn secondary and outline badges for flag kinds and transient states.

### Cards / Containers
- **Frame:** graphite panel, xl radius, hairline border, 6px inset; a 36px header row with the title left and a Mist aside (usually mono figures) right; content always in a Well.
- **Well:** inset surface, lg radius, hairline border, 16px padding.
- **Card:** shadcn Card for a job that needs the user; its body is a Well; a job opened from a notification gets a cobalt ring.

### Inputs / Fields
- **Style:** input-hairline fill and border, lg radius, 32px; the caret is scarlet.
- **Focus:** cobalt ring.
- **Choices:** outline toggle groups for small sets (Dry / Live), switches for on/off.

### Navigation
- Ghost buttons with a Lucide icon; the open page has the sidebar-accent fill and porcelain text, others are Mist. The product mark is a scarlet ring, a station of the line.

### Line Map (signature)
The night as SVG: a dotted scarlet line ahead at 35%, a solid 7px scarlet line up to the station reached. Stations are porcelain rings (Mist before they are reached); the current one is filled scarlet and breathes three times. Branches leave between Tailor and Report with a 45-degree bend and drop to termini in their state ink: filled for submitted, needs you and applying (the applying branch is dashed), open for waiting and held, a buffer stop for failed. Empty slots stay as faint hairline stubs. Every terminus is focusable with a tooltip naming the job and outcome. **OutcomeMark** draws the same terminus at 14px for legends and lists, so a state looks the same everywhere. History reuses the line as one thin 6px bar per night, its stations at their true length.

### Motion
All motion sits under `prefers-reduced-motion: no-preference`; otherwise the end state is shown. The line draws along its own path (900ms, branches 600ms, ease `cubic-bezier(0.16, 1, 0.3, 1)`); a terminus settles in 240ms when its state changes; notices ease in over 200ms; pages cross-fade over 180ms with View Transitions.

## Do's and Don'ts

### Do:
- **Do** put content in a Well inside a Frame, with the Frame's figures in its aside.
- **Do** draw a job's state with OutcomeMark and its ink from the outcome table, never a new dot style.
- **Do** set every figure, time and duration in Geist Mono, durations with units.
- **Do** change the theme by editing the CSS variables in `index.css` only.
- **Do** show the end state of every animation when reduced motion is asked for.

### Don't:
- **Don't** use scarlet for anything but the run line and its stations.
- **Don't** use a state ink decoratively or for a different state.
- **Don't** add shadows to Frames, Wells or Cards; use tone and hairlines.
- **Don't** build stat-card grids or plain admin tables where the line or a Frame with its list says it.
- **Don't** add a light theme; the app is dark only.
