# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

People looking for a job who let an agent apply for them overnight. Two audiences with equal weight:

- The author, who runs it every night in Germany: starts the night run before bed, reviews in the morning.
- Someone who just cloned the repository and ran `job-autopilot init`: needs to understand what each page is for, what an empty page means, and what to do next, without reading the docs.

They use it in a desktop browser on their Mac (`http://127.0.0.1:6090`), and sometimes on a phone on the same network for Tonight and Needs you.

## Product Purpose

A local control centre for the overnight pipeline: find about 15 relevant jobs, tailor a CV and cover letter for each from the user's own approved facts, apply one by one, and flag what needs the user. The dashboard is where the user starts, schedules, watches and stops runs, handles what needs them, follows every application, and keeps their library, answers and settings, without a terminal.

Success: in the morning the user sees in seconds what was sent (with proof), what needs them, and what went wrong; in the evening a run starts (or is scheduled) with one action.

## Positioning

It applies, not just tracks. Every submission comes from facts the user approved, with proof (confirmation page, screenshot, mail), and anything uncertain is handed back instead of guessed. Everything runs on the user's Mac; nothing personal leaves it except to the model endpoint they chose.

## Operating Context

- Evening: start a dry or live run, or rely on a daily schedule. Morning: run summary, Needs you, queued jobs to approve, provisional library text to approve.
- During a run: a job can need the user (CAPTCHA, login, unknown question, verification code); they solve it in the agent's browser and hand it back.
- Notifications (macOS, terminal-notifier) open the job in the dashboard.
- Data lives in the user data directory (`AUTOPILOT_DATA`): profile, library, answers.yml, search.yml, pipeline.yml, tracker. Run state is in `runs/state.db`.

## Capabilities and Constraints

- Served by the review server (`src/review/server.ts`) on 127.0.0.1:6090; same-origin JSON API; POSTs need a JSON body.
- Stack: React 19, Vite, Tailwind 4, shadcn (style base-nova) on Base UI, lucide icons. Components come from shadcn registries first (shadcn MCP configured in `.mcp.json`).
- Never shows a vault password unless the user asks for one site; never prints secrets.
- Discovery searches Germany today; other countries are a later phase.
- Terms: run (dry or live), phase, Needs you, queued (held by the gate for approval), provisional text, library, answers, tracker status (Found, Drafted, Queued, Submitted, Interview, Rejected, Skipped).

## Evidence on Hand

Real data only from the user's own runs; screenshots and tests use the fictional user in `examples/user-data`. No invented companies, counts or success rates in empty states or copy.

## Product Principles

1. The morning answer first: what was sent, what needs you, what failed.
2. Proof over claims: every "submitted" links to its evidence.
3. Hand back, never guess: uncertainty becomes a clear task for the user.
4. A new user can find their way without docs: each page says what it is for and what to do when it is empty.
5. Calm by default: it runs while the user sleeps; nothing shouts unless it needs them.
