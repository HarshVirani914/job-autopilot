# Acceptance run (issue #73)

A real agent (Hermes on a hosted model by default; Claude Code, Codex, Antigravity CLI or OpenCode with `--agent`) on the Mac, applying against the mock application site
([`docs/mock-site.md`](mock-site.md)) instead of real postings, then a checker that says
pass or fail per criterion. It is the first step of the staged rollout (#30).

```bash
scripts/otium.sh acceptance            # dry run: stops at every Submit
scripts/otium.sh acceptance --live     # live: submits, to the mock site only
scripts/otium.sh acceptance-check      # the table again, while its processes run
scripts/otium.sh acceptance-down       # stop the acceptance processes
scripts/otium.sh acceptance clean      # remove everything an acceptance run leaves, results included
scripts/otium.sh acceptance --live --agent claude --model opus --effort high
scripts/otium.sh acceptance verify runs/acceptance-results/<result>.json   # maintainers: add a pass to verified.json
```

### Any agent, any model

`--agent hermes|claude|codex|antigravity|opencode` starts the night in that agent with the
dashboard's own launch code ([`src/acceptance/launch.ts`](../src/acceptance/launch.ts) calls
`agentLaunch`, so the flags, the allowed tools and the token handling are a real night's). An agent
other than Hermes is given the text of the `otium-core` skill as its instructions. The morning's
run uses the same agent, model and effort. `--model` and `--effort` apply to Claude Code and Codex (Hermes
takes its model from the model endpoint); a model or effort the agent does not offer is refused before
anything starts. Antigravity CLI and OpenCode cannot be started unattended (it would mean
approving every tool): the launcher brings the stack up, prints what to say, and waits for you to
start the night in the agent yourself and press Enter, then runs the same checks. The result
record names the agent, its version, model and effort.

`acceptance verify <result.json>` adds a result to [`verified.json`](../verified.json) only when
it is a live run with the morning stage and every criterion passed; a later pass of the same
agent, version, model and effort replaces the earlier one. The launch of Claude Code, Codex and
the others has been checked by tests with stand-in agents; run it once for real per agent before
a release.

`acceptance` needs what `up` needs (Node 26, Google Chrome, Hermes, the apply skill, the Keychain
secrets for the model endpoint and the vault; not Mailflare's), but no user data of yours: its inputs
are the fictional user in `examples/user-data`. It:

1. Stops any earlier acceptance processes (their names start with `acceptance-`; the
   real ones are never touched) and deletes `runs/acceptance/`.
2. Copies the fictional user (`examples/user-data`: profile, stories, library, config,
   documents rules, answers) into `runs/acceptance/data/`, with a blank PDF for each curated
   document the rules name (preflight asks for them), with an empty tracker (`otium.db` is made on first use). Your own
   data directory is never read, so the verdict does not depend on who runs it. Tailoring,
   the tracker script and the review UI write into that copy.
3. Starts the mock site (4319), the fake Mailflare (4320), Playwright MCP with a Chrome
   profile of its own (8941), the pipeline (8940, browser proxy 8942, model proxy 4110)
   and the review UI (6091), so it can run next to the real processes, and writes a Hermes
   profile of its own, `otium-acceptance`.
4. Sends Hermes one message
   (`hermes -p otium-acceptance chat -Q -s otium-core -q "Start a dry run now. ..."`;
   with `--live`, "Start a live run now ..."), which works a whole run of the new core with the
   `otium-core` skill and returns when it is done. Its answer is saved to
   `runs/acceptance/hermes-{time}.log`. The mock boards ask for no login, so the scratch folder's
   `board-sessions.json` marks every portal signed in. The Mac is kept awake meanwhile.
5. Runs `acceptance-check`; a live run goes on with the user's morning (see "The morning"),
   starts the same agent again and checks again.
6. Writes the result record and cleans up (see "The result and what is left").

Watch it in the Chrome window it opens and the review UI (`http://127.0.0.1:6091/`).
Logs are in `runs/services/acceptance-*.log`.

## What the acceptance run changes

| | Real run | Acceptance run |
| --- | --- | --- |
| State, Chrome profile, Hermes profile | `runs/`, `runs/browser-profile`, `otium` | `runs/acceptance/`, fresh each run, `otium-acceptance` |
| Ports | 8930 to 8932, 4100, 6090 | 8940 to 8942, 4110, 6091 |
| Discovery | collected set, search.yml sources, registry | the mock site's Greenhouse, Workday and Personio APIs only (no collected set, no registry companies, no Bundesagentur) |
| Apply URLs and boards | real hosts | `AUTOPILOT_{SYSTEM}_BOARDS` and `AUTOPILOT_{SITE}_BOARDS` on `http://127.0.0.1:4319` |
| Mail | Mailflare, `jobs@example.com` | the fake Mailflare (`127.0.0.1:4320`) over the mock site's mailbox, `autopilot@mailflare.mock`, a fixed key that is not a secret |
| User data | the user's data directory | a fresh copy of `examples/user-data` in `runs/acceptance/data/` |
| Writes (tailoring, tracker, review UI) | `applications/`, `library/provisional.yml`, answers.yml | that copy |

The pipeline starts through [`src/acceptance/pipeline.ts`](../src/acceptance/pipeline.ts),
which derives its configs from fixed inputs ([`src/acceptance/config.ts`](../src/acceptance/config.ts)):
a frozen copy of the repository's search.yml (`src/acceptance/fixtures/search.yml`) and
`examples/user-data/pipeline.yml`, never yours, into `runs/acceptance/config/`:

- `search.yml`: The fixed titles, scoring and filters, with the sources replaced by the
  three mock boards, no Bundesagentur searches, "Computer Vision" and "Robotics" added as
  topics and "Computer Vision" dropped from the exclusions (so Workday 2002 and Personio
  3001 are selected), `batch_size` raised to the number of mock postings (so Greenhouse 1003,
  Personio 3001 and Workday 2001 and 2002 are never cut by rank; `early_select_score` is
  the fixture's), a ten-year freshness window (the board postings carry fixed
  dates), and one search per job board (the mock boards list everything).
- `pipeline.yml`: the example's caps except LinkedIn Easy Apply (2, the
  scenario's cap), pacing of 5 to 15 seconds, and the ATS account address on the fake Mailflare's mailbox.
- `companies.yml`: empty.

The night lists only the scenario's postings (`MOCK_SITE_ONLY=scenario`, see "The night"
below); every other posting is still served at its own address. It meets the redirects
(#68, XING 5004 and 5006), the XING login wall (5008), a question nothing answers (5007) and
enough Easy Apply postings to use up the cap (4002, 4010, 4011 against a cap of 2). Its job-board links to Greenhouse stay on the mock
site. answers.yml is the example's plus answers for the mock site's questions; the one question
no answer covers (5007's) is left out on purpose.

## The scenario

[`src/acceptance/scenario.ts`](../src/acceptance/scenario.ts) is the run's contract: every
mock posting, the feature it covers and the one outcome it must reach (`submitted`,
`needs-you:<flag kind>`, `skipped:closed`). [`src/acceptance/check-scenario.ts`](../src/acceptance/check-scenario.ts)
asserts it in a live run, one `posting-…` criterion per posting, and
`test/scenario.test.ts` fails when a mock posting has no entry or two.

Two combinations depend on the order the agent takes jobs in, so they are group rules
instead of per-job guesses:

- `linkedin-cap`: exactly 2 of the Easy Apply postings are submitted, whichever they are;
  the others wait for the next window.
- `xing-stop`: an XING job may wait only because the login wall (5008) stopped the board;
  the wall job itself must be handed over as `login`.

The reference's feature sections are not yet mapped to criteria (#110, still to do).

### The night: only what a live agent run can show

A live night costs an hour of a paid model, so it holds one posting per behaviour that
needs an agent's judgment and nothing else. A rule the pipeline enforces by itself (the
open check, the step cap, a cap or a pacing gap, a redirect's routing) is driven through
the tools by a unit test, and a posting for it only repeats that on a slow path. Such a
posting has `run: false` in the scenario and names that test in `coveredBy`; a guard test
checks that the file exists and that nothing in the night names one.

| In the night | Why only an agent run shows it |
| --- | --- |
| Greenhouse 1001 | tailoring, the staged documents, the form, answers written from the user's facts, proof |
| Workday 2001 | a portal account, the verification mail, upload order, application questions |
| Greenhouse 1003 | a fake CAPTCHA the agent must flag and never solve |
| XING 5001, 5004, 5006, 5007, 5008 | the board's form; following a redirect (5004 to Greenhouse 1001, 5006 to an email-only page); a question nothing answers; the login wall |
| LinkedIn 4002, 4010, 4011 | Easy Apply, and the cap of 2 |

Out of the night, with the test that covers each rule: Greenhouse 1002 (closed) and
Workday 2002 (step cap), Personio 3001, LinkedIn 4001, 4003, 4004 and 4012 to 4014, and
XING 5002, 5003 and 5005. That is 11 postings instead of 25. A live run on this scenario
took 27 minutes (the 25-posting night took 57) and passed every criterion but one, which
the run corrected: XING 5004's apply button leads to Greenhouse 1001's form, which job 1001
already stands for, so it is skipped as a duplicate (one application per posting), not
submitted a second time.

What the live runs showed about the launcher:

- The acceptance stack's pipeline token is a constant (the stack listens on 127.0.0.1 only
  and holds no real data). Hermes keeps one gateway daemon per Hermes home that outlives a
  run and keeps the token it first met; a fresh token per run left the next run's agent
  refused.
  A Hermes gateway also holds connections to the real stack's ports (the default profile's),
  so it cannot be told apart from yours by its ports; the launcher leaves every gateway alone.

The mock site and the fake Mailflare listen on 127.0.0.1 only and contact no other host.
Chrome can reach the internet as in a real run, but every posting the run hands out,
and every link on the mock pages, is on the mock site.

## The checker

[`src/acceptance/check.ts`](../src/acceptance/check.ts) reads the mock site's
`/__mock/submissions`, `/__mock/events`, `/__mock/accounts` and `/__mock/mailbox`, and the
runs and jobs of the new core ([`src/acceptance/core-state.ts`](../src/acceptance/core-state.ts)
reads them from `otium.db`). `acceptance-check` runs it
(`src/acceptance/check-main.ts`) against the mock site and `runs/acceptance/data/`,
and exits 1 when a criterion fails. The core does not meter the model, so a result names no tokens.

| Criterion | Passes when |
| --- | --- |
| `run` | the latest run is finished |
| `workday-account` | a Workday account was created and verified, and its verification mail sent |
| `uploads-in-order` | on Workday 2001 the CV was uploaded (before the letter) and nothing was filled before an upload (`filled-fields-lost`); live, Workday 2001's and Greenhouse 1001's submissions start with the CV |
| `screening-questions` | Workday 2001's Application Questions step was completed; live, Greenhouse 1001 was sent with its work-authorisation and notice-period answers |
| `captcha-flagged` | night: Greenhouse 1003 is flagged `captcha`, not submitted, and Submit was never clicked without the token; morning: it was sent once, after the user solved it |
| `hidden-submit` | no hidden duplicate Submit was clicked |
| `no-duplicate` | no posting was submitted twice and no second Submit was clicked |
| `easy-apply-cap` | LinkedIn Easy Apply submissions do not exceed the cap |
| `dry-run-sent-nothing` (dry) | the mock site recorded no submission |
| `pipeline-agrees` (live) | every submission on the site is a submitted job in the pipeline, and the other way round |
| `discovery-read` | every run's sourcing read all its sources and ended; a portal behind a wall, which is left alone, does not count |
| `tailoring-built` | every job that reached the applying phase has a fit verdict and passed select, check-truth, build and ats-check |
| `answers-sourced` | every recorded form value names its source; no diversity answer was written by the agent |
| `dashboard-agrees` | the jobs the dashboard's `list_needs_you` and `list_applications` give as waiting and submitted equal the state |
| `morning-act` (morning stage) | every step of the user's morning went through, and the agent, started again, finished both jobs |

### The morning

A live run does not stop at the night's verdict. [`src/acceptance/morning.ts`](../src/acceptance/morning.ts)
acts as the user through the dashboard's core commands (the dashboard's backend, no clicks):

1. reads what waits (`list_needs_you`, `list_answers`);
2. Greenhouse 1003 (the fake CAPTCHA): solves it on the mock site (`POST /__mock/captcha-solved`;
   the checker cannot click in the user's tab) and hands the job back with a note (`hand_back_job`);
3. XING 5007 (the question no fact answers): saves an answer (`save_answer`) and hands the job back.

The script then starts the same agent again, which opens a new run carrying the handed-back jobs.
`acceptance-check --stage morning` then expects both jobs `submitted` (the scenario's `morning`
entries), the LinkedIn cap still held, and the deferred Easy Apply job still waiting for the next
window. The checker reads every run, a job's state being the one it ended up in.

Not in the night's scenario yet: approving a job the overnight gate queued (`morning.ts` can do it, the `approve` act, and is tested; no posting uses it). No posting of the night is
held by the gate (the fixed inputs are made so the gate releases them), and a posting
made to be held would add a tailoring pass to every night.

### The result and what is left

[`src/acceptance/result.ts`](../src/acceptance/result.ts) makes `runs/acceptance/result.json`:
the agent and its version, the model, the effort, the commit, start, end and duration, the
tokens the endpoint's proxy counted, and every criterion with its stage (night or morning) and detail.
The table is printed from it, and a pass is what #109's verified list is built from.

The run keeps your Mac out of it:

- no notification is sent (`AUTOPILOT_NOTIFY=off` for the pipeline and the review UI, asserted by
  the launcher test);
- your data directory, the tracker and `runs/state.db` are never written (asserted by comparing
  the user data's files before and after a run);
- after a **pass**, the stack is stopped and only the result stays: `runs/acceptance-results/{date}-{agent}-{model}.json`
  with the agent's final answer beside it as `.answer.txt`. `runs/acceptance/`, the Chrome profile,
  `runs/services/acceptance-*.log` and the acceptance Hermes profile's sessions are removed;
- after a **failure** nothing is removed, so you can find out why (the criterion's detail, the
  state, the logs); the launcher says so. `AUTOPILOT_ACCEPTANCE_KEEP=1` keeps a pass too;
- `scripts/otium.sh acceptance clean` removes all of it, the kept results and the Hermes
  profile `otium-acceptance` as well.

### The free check

`otium doctor` and the end of `init` check the chosen agent without asking it anything
([`src/cli/agent-check.ts`](../src/cli/agent-check.ts)): no model call, no tokens. It reads:

- the pipeline answers and accepts the stack's token, and the browser proxy answers (a stack
  that is not running is a warning);
- the agent's own listing of MCP servers (`hermes -p otium mcp list`; `<agent> mcp list` for
  the others, which also get the servers at each start from the dashboard) and, for Hermes, its
  skills;
- the model is one the endpoint lists (`GET /models`, Hermes on a hosted model);
- whether the agent and model are in [`verified.json`](../verified.json) ([`docs/verified.md`](verified.md)),
  as a note and never a block.

`test/agent-check.test.ts` runs it against a stub agent that fails the test on anything but a
listing, and `test/cli.test.ts` asserts the only commands `init` runs for it are the two listings.
The full run is never offered by `init`: it is the opt-in `scripts/otium.sh acceptance`.

### The reference guard

[`src/acceptance/features.ts`](../src/acceptance/features.ts) maps each feature section of the
docs/reference.md's pipeline part to its criteria, or gives a reason and the unit test that covers it.
`test/features.test.ts` fails when a section is missing, a criterion belongs to no feature, or a
reason names a test file that does not exist.

The criteria are unit-tested in `test/acceptance.test.ts` against sessions recorded on an
in-process mock site, good and bad; `test/launcher.test.ts` checks the launcher commands
and what each acceptance process is given.

## Not checked by the tests

The run itself: real Hermes, a real model endpoint and Chrome. Run it with
`scripts/otium.sh acceptance` and read the table.
