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
| `run_discovery` | In `discovery`: fetch job boards, store their postings and add them as jobs; jobs that fail a hard filter become `filtered` with the reason |
| `select_jobs` | In `selection`: keep the top N discovered jobs (default 15) as `selected`, skip the rest |

Phases: `warm-up`, `discovery`, `selection`, `tailoring`, `applying`, `reporting`.
Job states: `discovered`, `filtered`, `selected`, `drafting`, `drafted`, `gated`,
`queued`, `applying`, `needs-you`, `submitted`, `failed`, `skipped`.

State lives in SQLite (`node:sqlite`) at `AUTOPILOT_STATE_DB` (default
`runs/state.db`), so a restarted server picks up where it stopped.

### Discovery

Each adapter normalises postings into one job shape: stable id (a hash of the source
and the source's own posting id), source, company, title, location, description,
posted date, apply URL, first seen, last seen and content hash. Greenhouse is the
first adapter.

Hard filters read the `logistics` block of the profile at `AUTOPILOT_PROFILE`
(default `../Resumes/profile/personal_profile.yml`): location (roles tied to a country
other than Germany), on-site rules (remote preference, relocation), start date (before
the earliest start) and study end (student roles that start or run past the end of
enrolment). Weekly hours are not filtered; they are settled with the company. A job is
filtered only on clear evidence in its posting. Until weighted scoring exists,
selection ranks by newest posting.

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
- The Germany location signals in `src/discovery/filters.ts` come from
  [ashishtiwari03/work-in-germany](https://github.com/ashishtiwari03/work-in-germany)
  (`config.yml`), MIT License, Copyright (c) 2026 Ashish Tiwari.
