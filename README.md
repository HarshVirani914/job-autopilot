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

Phases: `warm-up`, `discovery`, `selection`, `tailoring`, `applying`, `reporting`.
Job states: `discovered`, `filtered`, `selected`, `drafting`, `drafted`, `gated`,
`queued`, `applying`, `needs-you`, `submitted`, `failed`, `skipped`.

State lives in SQLite (`node:sqlite`) at `AUTOPILOT_STATE_DB` (default
`runs/state.db`), so a restarted server picks up where it stopped.

Requires Node 26 (LTS) or later; `nvm use` picks the version from `.nvmrc`. TypeScript
runs directly through Node's type stripping, with no build step.

```bash
nvm use
npm install
npm run pipeline      # MCP server on stdio
npm run typecheck     # tsc --noEmit
npm test              # node --test, driving the server as an MCP client
```
