# job-autopilot

An overnight pipeline that finds about 15 relevant jobs, tailors a CV and cover letter
for each with the existing `Resumes/cv/` scripts, and applies to them one by one,
flagging any job that needs Harsh for the morning. The full design is in
[`docs/spec/job-autopilot-v1.md`](docs/spec/job-autopilot-v1.md); one-time setup is in
[`docs/setup/prerequisites.md`](docs/setup/prerequisites.md).

## Pipeline MCP server

A TypeScript (strict) MCP server that owns the run state. Agents drive a run only
through its tools:

| Tool | What it does |
| --- | --- |
| `start_run` | Start a run in phase `warm-up`; `dry_run: true` stops before every final Submit |
| `get_status` | The latest run (phase, status, dry-run flag) and the state of each job |
| `stop_run` | Halt the open run; its phase and jobs are kept |
| `resume_run` | Continue the open run from its saved phase |
| `complete_phase` | Mark the current phase done and move to the next; after `reporting` the run is finished |
| `run_discovery` | In `discovery`: fetch job boards (default: the sources in `search.yml`), store their postings and add them as jobs; skip what the tracker has, filter with the reason, score the rest |
| `select_jobs` | In `selection`: keep the top N discovered jobs by score (default: `batch_size` in `search.yml`) as `selected`, skip the rest |

Phases: `warm-up`, `discovery`, `selection`, `tailoring`, `applying`, `reporting`.
Job states: `discovered`, `filtered`, `selected`, `drafting`, `drafted`, `gated`,
`queued`, `applying`, `needs-you`, `submitted`, `failed`, `skipped`.

State lives in SQLite (`node:sqlite`) at `AUTOPILOT_STATE_DB` (default
`runs/state.db`), so a restarted server picks up where it stopped.

### Discovery

Each adapter normalises postings into one job shape: stable id (a hash of the source
and the source's own posting id), source, board, company, title, location,
description, posted date, apply URL, first seen, last seen and content hash.
Greenhouse is the first adapter.

What is searched and how it is scored lives in [`search.yml`](search.yml)
(`AUTOPILOT_SEARCH`, default `search.yml`): titles in English and German, title
exclusions, the search area and remote rules, the freshness window, the highest
German level, sources, score weights and the batch size. It was seeded from the
career-ops `portals.yml` and the profile's logistics, and is read on every call.

For each posting, `run_discovery`:

1. **Merges cross-source duplicates.** Postings with the same normalised company,
   title and city are one job, listed with every source. The job keeps the id of the
   posting seen first, across runs.
2. **Skips what the tracker has.** A posting at a company in the tracker
   (`AUTOPILOT_TRACKER`, default `../Resumes/applications/tracker.yml`, read-only)
   with the same apply URL, or the same or a near-duplicate role, is `skipped`. A
   different team at the same company is kept.
3. **Applies the hard filters**, each with its reason: search titles and exclusions,
   freshness, location (roles tied to a place outside Germany), on-site rules
   (remote preference, relocation), start date, study end, and German above B2. The
   German parser reads CEFR levels and German or English phrasing ("verhandlungssicher",
   "fließend", "gute Deutschkenntnisse", "native", "fluent") into a level and a
   confidence; only a clear requirement (confidence 0.7 or more) filters, and German
   named as a wish never does. Weekly hours are not filtered. Logistics come from the
   profile at `AUTOPILOT_PROFILE` (default `../Resumes/profile/personal_profile.yml`).
4. **Scores the rest** from 0 to 1: must-have coverage (50%: the known terms in the
   posting's requirements that the profile's skills cover), role type (25%: Werkstudent
   = internship > full-time starting after enrolment > other full-time), freshness
   (15%) and angle match (10%). `get_status` shows each job's score and breakdown.

Content hashes mark each posting new, changed or unchanged against the previous read,
and first-seen and last-seen dates persist across runs. A changed posting is
evaluated again; a posting gone from a board that was read completely is marked
removed and its job skipped.

Other settings: `AUTOPILOT_GREENHOUSE_API` overrides the Greenhouse API base URL, and
`AUTOPILOT_NOW` fixes the clock to an ISO timestamp (tests use both).

Requires Node 26 (LTS) or later; `nvm use` picks the version from `.nvmrc`. TypeScript
runs directly through Node's type stripping, with no build step.

```bash
nvm use
npm install
npm run pipeline      # MCP server on stdio
npm run typecheck     # tsc --noEmit
npm test              # node --test, driving the server as an MCP client
```

## Credits

- The Greenhouse adapter (`src/discovery/greenhouse.ts`) is ported from the Greenhouse
  scraper in [kalil0321/ats-scrapers](https://github.com/kalil0321/ats-scrapers),
  MIT License, Copyright (c) 2026 Kalil Bouzigues.
- The Germany location signals in `search.yml` (`locations.inside`) come from
  [ashishtiwari03/work-in-germany](https://github.com/ashishtiwari03/work-in-germany)
  (`config.yml`), MIT License, Copyright (c) 2026 Ashish Tiwari.
- The titles, exclusions and Greenhouse boards in `search.yml` were seeded from the
  `portals.yml` of [career-ops](https://github.com/santifer/career-ops), MIT License,
  Copyright (c) 2026 Santiago Fernández de Valderrama.
- Further Greenhouse boards in `search.yml` were found by scanning the board lists of
  [ashishtiwari03/work-in-germany](https://github.com/ashishtiwari03/work-in-germany)
  (`config.yml`) and [kalil0321/ats-scrapers](https://github.com/kalil0321/ats-scrapers)
  (`ats-companies/greenhouse.csv`), both MIT License.
