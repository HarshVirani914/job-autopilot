---
version: 1
slug: "web-src-app-tsx"
primary_target: "web/src/App.tsx"
related_targets: ["web/src"]
---

# Dashboard (web/)

Scope: the whole local dashboard (Tonight, Needs you, Pipeline, Job, Library and answers, History, Settings). Mode: Operate. Desktop browser first; Tonight and Needs you must work at 390 px.

Audience and job: the author and new users equally. Evening: start or schedule a night. Morning: what was sent with proof, what needs you, what failed. Constraints: dark only, every colour and the radius are shadcn CSS variables in web/src/index.css so the theme can be swapped like any shadcn project; components from shadcn registries first (coss, kibo-ui, reui, diceui).

## Direction contract

THESIS: A night is a line on a night-blue rail map. Phases are stations, jobs branch off the line and end at a terminus coloured by outcome. Refuses the stat-card-and-table admin template.

OWN-WORLD: Midnight-blue ground and graphite-blue nested frames (a card holding an inset well, as coss and kibo do), hairline borders at white 8%. One scarlet line colour for the run, porcelain station rings, state inks: green submitted, amber needs you, cobalt applying, red failed. Geist for text, Geist Mono for every figure. All as tokens: --background, --card, --well, --line, --chart-1..5.

STORY: The user sees where tonight's run is (which station), how many jobs reached a terminus, what needs them, and when the next night leaves; they act with one button.

FIRST VIEWPORT: Left nav rail (Tonight active, Needs you count). Header: night number, mode, start time, the run's state as a sentence; Start dry / Start live or Stop isolated on the right. A full-width frame holds the line map, stations with real stage times, job branches as coloured termini. Under it three frames: submitted with proof, Needs you (first two), next night with the schedule.

FORM: Night line map, challenger "wayfinding-cartography-signage-midnight-transit-diagram" fused, chosen over the roll's lead (Night barcode) in a bolder re-roll. seed:c14152ad260e640e

Signature interaction: the line map is live; the train dot moves along the line as phases complete, branches grow as jobs finish, hover on a terminus shows the job. History reuses the same line, one thin line per night. Motion: a line draws along one axis only, reduced motion shows the end state.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
