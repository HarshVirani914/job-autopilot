# Architecture

A short map of Otium: the processes, the phases of a night, and where things live.
Each phase is described in full in the [reference](reference.md); the vocabulary is in
[CONTEXT.md](../CONTEXT.md).

## The idea

The pipeline is a server that owns the run. An agent is a controller: it calls the pipeline's
tools, and the pipeline decides what is allowed, records what happened and keeps the state. Any
agent that speaks [MCP](https://modelcontextprotocol.io) can therefore drive the same night, and a
crash resumes from the saved state instead of starting again.

## Processes

Everything runs on one Mac as plain processes, started by the launcher
([`scripts/otium.sh`](../scripts/otium.sh)), all on `127.0.0.1`.

| Process | What it is |
| --- | --- |
| **pipeline** | The MCP server over HTTP with a bearer token. It holds the run's state (SQLite), runs the CV and tracker commands, enforces pacing, and serves the model proxy and the browser proxy. |
| **browser** | Playwright MCP driving Google Chrome with a profile of its own. The agent reaches it only through the pipeline's browser proxy. |
| **review UI** | The dashboard and its API (`http://127.0.0.1:6090`): start, stop and schedule, the morning review, settings. |
| **agent** | Hermes Agent by default, or Claude Code, Codex, Antigravity CLI or OpenCode. It holds no secret and has no shell, file or web tool while it works. |
| **launchd** (optional) | The on-demand start and the daily schedule. |

The **browser proxy** redacts secrets from what the agent sees, refuses CAPTCHA elements, uploads only
files from the staging folder, and opens only http(s) pages. Details and the threat model are in
[SECURITY.md](../SECURITY.md).

## A night

A run moves through phases; each is a set of tools the agent calls, and the pipeline refuses a
tool outside its phase.

1. **Warm-up and discovery**: read the collected set (public postings gathered by a scheduled
   GitHub Actions workflow, or on this Mac) and the boards; normalise, filter by your
   logistics, de-duplicate against your tracker, score.
2. **Selection**: keep the best batch; for a posting on a job board, follow it to the real
   application form before tailoring.
3. **Tailoring**: per job, a fit check against your facts, a CV and a cover letter built from approved text,
   a truth check and an ATS check. Up to eight delegated agents work in parallel.
4. **Overnight gate**: a job is released only when its fit is `apply`, nothing required is missing,
   the checks passed and no critical proposed text was used. The rest are queued for you.
5. **Applying**: one job at a time in real Chrome, following the system's runbook; screening
   questions are answered from your approved answers, with the source recorded.
6. **Reporting**: a summary, the tracker updated, proof saved. Replies are read later.

The **morning**: you read what was sent and what needs you, answer, approve or hand a job back, and the
same agent resumes it in a short apply-only run.

## The core

> The overview above describes the first pipeline's phases and is due for a rewrite.

The pipeline is [`src/core/`](../src/core), run by the service in
[`src/service/`](../src/service). There are no phases: each job moves on as soon as it can,
and the agent just asks for the next task.

| Part | What it does |
| --- | --- |
| **Commands** | One list, served to agents (`/mcp`), the dashboard (`/api/commands`) and `otium`. |
| **Ledger and events** | One entry per job ever taken on, and an append-only log of every change, in `otium.db`. |
| **Job stages** | Sourced, scored, selected, checked open, tailored, gated, staged, applying, applied, with needs you, retrying, closed and skipped beside them. One table says which moves are allowed. |
| **Orchestrator** | The service's own loop: it sources and selects, checks postings are open, gates and stages, retries failures and pauses a run while the model is unreachable. |
| **Tasks** | The work only an agent can do (tailoring, applying), handed out under a lease. |

There are no phases: each job moves on as soon as it can, and the agent just asks for the next
task. `scripts/otium.sh run live|dry --core` starts such a run (see the
[reference](reference.md#running-it) for what it cannot do yet).

## Where things live

| What | Where |
| --- | --- |
| Your facts, stories, approved text, answers, tracker | The **user data directory** (`AUTOPILOT_DATA`, default `user/`), never in the repository |
| Run state, summaries, proof, logs, staged uploads, the vault | `runs/` (git-ignored) |
| Secrets (model key, mailbox password, vault key) | The macOS Keychain |
| Settings | Otium's settings store, `otium.db` in your data directory ([ADR 0002](adr/0002-settings-in-the-user-database.md)); `autopilot.env` (git-ignored) only for `AUTOPILOT_DATA` and the other folders |
| Runbooks | [`runbooks/`](../runbooks): one YAML per application system |
| Agent skills | [`hermes/skills/`](../hermes/skills): the run and apply skills every agent reads |

## Limits on volume

Caps per board over any 24 hours (a run may start at any hour), a random gap between actions on a
board, board stops after a warning or login wall, and rotation across boards. They are configured in
`pipeline.yml`; see [pacing in the reference](reference.md#caps-and-pacing).

## Verification

The [acceptance run](acceptance.md) plays a whole night and the user's morning against a mock
application site and checks every criterion. An agent and model that pass are added to the
[verified list](verified.md).
