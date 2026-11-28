# Contributing to Job Autopilot

Thank you for helping. This guide covers how to set up, what the code looks like, how to test, and
how to add the three things people add most: a job-board adapter, an application runbook and an agent.

By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities privately
as [SECURITY.md](SECURITY.md) says, not in a public issue.

## Before you start

- **Search first.** Look at [open issues](https://github.com/HarshVirani914/job-autopilot/issues) and the
  [documentation](docs/index.md). Bigger changes (a new phase, a new tool, a change to what the agent may
  do) are worth an issue before the code, so the design is agreed.
- **Read the vocabulary** in [CONTEXT.md](CONTEXT.md): run, job, posting, story card, library, provisional
  item and the rest mean something exact here, and code and docs use those words.
- **The invariants are not negotiable.** A change must not let the pipeline solve a CAPTCHA, log in to a job
  board, invent a fact, write a diversity answer, submit twice, or give the agent a tool beyond the pipeline and
  the browser proxy. See [SECURITY.md](SECURITY.md).

## Development setup

You need macOS (the launcher uses launchd and the Keychain; most code and tests also run elsewhere),
**Node.js 26 or newer** (`.nvmrc`) and git.

```bash
git clone https://github.com/HarshVirani914/job-autopilot.git
cd job-autopilot
npm ci
npm --prefix web ci          # the dashboard's own dependencies
npm run typecheck
```

For a full local setup run `./job-autopilot init`. You do not need it to run the tests: they use fixtures and
the built-in mock application site.

## Code conventions

- **TypeScript in strict mode, run directly by Node 26** with type stripping. Use only erasable syntax: no
  `enum`, `namespace` or parameter properties. Import local files with their `.ts` extension.
- **No build step** for the server code; `web/` is a Vite app with its own `package.json`.
- **Tests drive a public seam.** For the pipeline server that is [`test/harness.ts`](test/harness.ts), which starts
  the real server and calls its tools as an MCP client. Assert on tool results and resulting state. Seed state
  through the store only when no tool can create it yet, and say so in the test.
- **Fail loudly at boundaries** (a file the user edits, a network response) with a message that names the file or
  field and what to do. Do not swallow errors.
- **Plain language** in messages, docs and UI: say what happened and what to do next.
- **Credit ported code** in the README's Credits section with its licence, when you bring in code from another project.
- Comments say *why*, not what. Keep a change focused; do not reformat unrelated code.

## Running the tests

```bash
npm run typecheck
node --test test/accounts.test.ts          # the files your change touches
npm test                                   # the whole suite, two files at a time (about 5 minutes)
```

Each test file starts its own pipeline server, so **run the files you touched** while you work and the whole
suite before a pull request that reaches many places. `npm run test:ci` runs every file in parallel and is heavy.

CI runs on pull requests and on `main` only, skips docs-only changes, and cancels a run when a newer push arrives.

### Trying a whole night safely

The [acceptance run](docs/acceptance.md) plays a night and the user's morning against the mock application site
and prints pass or fail per criterion. A change to applying, runbooks or the agent skills should keep it passing.
It uses a model, so it costs time and tokens; run it for such changes, not for every one.

```bash
scripts/autopilot.sh acceptance --live
```

## Project layout

```text
src/discovery/   adapters per ATS, Bundesagentur, filters, scoring, dedupe
src/tailoring/   fit, selection, CV and letter commands, provisional items
src/gate/        the overnight gate
src/applying/    next_application, runbooks, landing, proof, handoff
src/pipeline/    the MCP server, the run state machine and the SQLite store
src/pacing/      run window, caps, pacing, site stops
src/accounts/    portal accounts, vault, verification mail, the browser proxy
src/review/      the dashboard's server: Tonight, Needs you, morning review, settings, keep going
src/agents/      detecting and installing Job Autopilot into the user's agents
src/cli/         `job-autopilot init`, `doctor`, `login`
src/acceptance/  the acceptance run's scenario, checker and morning
src/mock-site/   the mock application site and mailbox
web/             the dashboard (React, shadcn/ui)
runbooks/        one YAML per application system
hermes/skills/   the run and apply skills every agent reads
```

## Adding a job-board adapter

1. Add `src/discovery/<system>.ts` that reads the system's public listing and returns postings in the shared
   shape (id from a hash of source and the source's own id, company, title, location, description, posted date, apply
   URL). Follow an existing one such as `lever.ts` or `recruitee.ts`; no API key, no login.
2. Register it in `src/discovery/adapters.ts` and in the board systems the registry knows (`src/discovery/registry.ts`).
3. Test it against recorded responses, as `test/adapters.test.ts` does. Never hit a live site from a test.
4. Document how the board is addressed in the [reference](docs/reference.md#discovery) and credit any seed list used.

## Adding an application runbook

A runbook is a YAML file in [`runbooks/`](runbooks) that tells the agent how one system's form works: the upload
order, the submit button, how success is recognised (by URL or page state, never by wording), the step cap and the
CAPTCHA wording. Start from `generic.yml`. Add a flow to the mock site ([`docs/mock-site.md`](docs/mock-site.md)) that
exercises each rule, and a test that loads it (`test/runbooks.test.ts` loads every runbook, so a malformed one
fails). **Careful with YAML:** a colon followed by a space inside a plain value turns it into a mapping.

## Adding or changing an agent

Agents are driven through MCP, so most work is detection, install and the headless launch:

- `src/agents/detect.ts` finds an installed agent; `src/agents/package.ts` builds its plugin or skills; `src/agents/install.ts`
  installs and removes them; `src/review/agents.ts` holds the headless launch for the dashboard.
- An agent that cannot be started headless without approving every tool is **attended**: do not add
  `--dangerously-skip-permissions`-style flags to start one unattended.
- Update [docs/setup/own-agent.md](docs/setup/own-agent.md), and note in [docs/verified.md](docs/verified.md) that it is
  unverified until a maintainer has run the acceptance run with it (`scripts/autopilot.sh acceptance --agent <agent>`).

## Commits and pull requests

- Branch from `main`; keep a pull request to one change that can be reviewed in one sitting.
- Write the commit message as what the change does and why. Reference the issue (`#123`).
- In the pull request say what you ran (typecheck, which test files, whether the acceptance run). Do not say "CI is green"
  as a reason to skip local tests.
- Update the docs and the [CHANGELOG](CHANGELOG.md) when behaviour changes.
- Never commit secrets, your user data directory, `runs/` or `autopilot.env`; they are git-ignored.

## Docs

User-facing docs live in [`docs/`](docs/index.md); the pipeline's tool-by-tool detail is in the
[reference](docs/reference.md). Write for someone who just cloned the repository: say what a thing is for, then how to use it.
