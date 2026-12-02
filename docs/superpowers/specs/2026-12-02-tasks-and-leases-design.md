# Tasks and leases, through to a tailored job (issue #187, spec #181)

## Intent

Work that needs an agent becomes a task. The pipeline creates it, an agent claims it under a
lease and reports the outcome. This is the first agent work on the new core: a selected job
reaches `tailored` through commands only.

## Goals

- Two agents never hold the same job's task.
- A report on a task that is no longer the agent's, or no longer current, is refused.
- A crashed agent's task returns to the queue when its lease runs out.
- A test playing the agent over MCP takes a selected job to `tailored`.

## Non-goals

Retries with backoff and model outages (#190), the gate and staging (#188), open checks,
carry-over, follow-to-form and fill-form tasks (#189), agent plugins and runbook changes.
The current pipeline's tools are not touched.

## Approaches

- **A, chosen:** the CV and letter tools become core commands and `Core.give` becomes
  asynchronous, so a command can run a CV subprocess outside the transaction and record the
  result afterwards. Every surface and test has to await it.
- **B:** `give` stays synchronous and the orchestrator runs the CV commands. The agent queues
  a run and polls, with several round trips, since `fit` output is needed before judging.
- Running the subprocess inside a synchronous command was ruled out: `build` can take
  minutes and would freeze the service.

## Design

**Tasks.** A new core table, under a new migration, holds tasks: run, job, kind (only
`tailor` for now), state, holder, lease expiry. A task is created in the same transaction as
the move that makes the job need tailoring: selection (early selection too), and a retry or
hand back to `selected` or `checked_open`. Skipping, dropping or parking the job cancels it.

**Claiming.** `next_task` hands out the queued task of the running run with the best score.
The holder is the connected agent plus an optional `worker` name, so two sessions of one
harness can be told apart. A holder that asks again gets the task it holds. With nothing to
hand out, the answer says whether sourcing is still running.

**Leases.** 30 minutes, renewed by every command on the task and by `renew_task`. An expired
task is closed and a new one is queued for the same job, so the old task id is refused from
then on, even for the same agent. Expiry is applied by the orchestrator and before every
claim or task command.

**Refusals.** A task command is refused when the task is unknown, held by someone else,
expired, cancelled or finished, or when its run is not running.

**Task content.** Job id, task id, lease expiry, posting (title, company, location, URL,
description), score, application folder, send date and start date.

**Checked open.** At the claim the job moves to `checked_open`, recording when the posting
was read and that no check was made. #189 adds the check for postings older than 6 hours.

**Tailoring commands** (agents only, each takes `task_id`): `record_job_posting`, `run_cv`,
`record_fit`, `build_application`, `propose_provisional`. They call the existing
`src/tailoring` leaf modules through one adapter in the core. The folder, front matter, fit
record, CV runs and proposals belong to the job within the run, so a second attempt goes on
in the same folder with what the first recorded.

**Reporting.** `report_task` with `done` needs the posting and fit recorded and every CV
command passed in order (today's `finish_draft` rule); the job moves to `tailored`, and the
stage records folder, verdict and proposals. With `failed` and a reason, the job is parked as
`retrying` with that cause.

**Events.** Claim, expiry, cancel and report each append a job event naming who.

## Left to the builder

Table columns, command schemas and descriptions, how the CV program is pointed at the test
fake, and how the parity test treats agent-only commands.
