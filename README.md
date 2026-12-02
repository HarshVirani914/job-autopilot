<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/otium/otium-horizontal-on-dark.svg">
    <img alt="Otium" src="docs/brand/otium/otium-horizontal-on-light.svg" width="320">
  </picture>
</p>

<p align="center">
  An overnight job-application pipeline that runs on your own Mac.<br>
  It finds relevant jobs, tailors a CV and cover letter for each from facts you approved,
  applies one by one, and leaves anything it is unsure about for your morning review.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-green"></a>
  <img alt="Node 26 or newer" src="https://img.shields.io/badge/node-%E2%89%A526-339933">
  <img alt="Platform: macOS" src="https://img.shields.io/badge/platform-macOS-lightgrey">
  <img alt="Status: pre-1.0" src="https://img.shields.io/badge/status-pre--1.0-orange">
</p>

<p align="center">
  <img src="docs/images/demo.gif" alt="A 20-second tour of the dashboard: a run in progress, a job handed back to you, the pipeline table with its filter and a job opened, and the settings page" width="760"><br>
  <sub><a href="docs/media/demo.mp4">Watch the tour as a video</a></sub>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#use-your-own-agent">Agents</a> ·
  <a href="#safety-and-what-it-will-not-do">Safety</a> ·
  <a href="docs/index.md">Documentation</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

---

## What it is

Applying for jobs is repetitive, and an agent that does it for you must not invent anything
about you. Otium is built around that rule:

- **It applies, it does not just track.** Every submission comes from facts you approved, with
  proof kept (the confirmation page, a screenshot, the mail).
- **Anything uncertain is handed back, never guessed.** A CAPTCHA, a login wall, a question
  your facts do not answer, or a sentence not in your approved text goes to a *Needs you*
  list. The pipeline never solves a CAPTCHA and never logs in to a job board for you.
- **It is local.** Everything runs as plain processes on your Mac, on `127.0.0.1` only. Your
  data stays in a folder you own and is never part of the repository.
- **Any agent can drive it.** The pipeline is an [MCP](https://modelcontextprotocol.io) server that
  owns the run; Hermes Agent is the default driver, and Claude Code, Codex, Antigravity CLI and
  OpenCode work too.

> **Status:** pre-1.0 and used daily by its author in Germany. macOS only for now. Only
> Hermes Agent on a hosted model has passed the full [acceptance run](docs/acceptance.md); the other agents are
> supported but [not yet verified](docs/verified.md). Treat the first nights as supervised.

## Features

| Area | What it does |
| --- | --- |
| **Discovery** | Reads public postings from company boards (Greenhouse, Lever, Ashby, SmartRecruiters, Workday, Personio, Recruitee, Join, Workable, softgarden, d.vinci), the Bundesagentur für Arbeit, and, in your own logged-in browser under daily caps, LinkedIn, XING, StepStone and Indeed. Filters, de-duplicates and scores them, then keeps the best batch. |
| **Tailoring** | Builds a CV and a cover letter per job, with sentences taken only from your approved library or a proposal you approve later. A truth check fails any claim with no source. |
| **Applying** | Fills application forms in a real Chrome, one job at a time, with a runbook per system (Greenhouse, Workday, Personio, Lever, Ashby, SmartRecruiters, SuccessFactors, LinkedIn Easy Apply, board forms and a generic one). Creates portal accounts and reads verification mail itself. |
| **Needs you** | CAPTCHAs, logins, unknown questions and critical new text pause that job and appear in the dashboard, with a one-click hand-off into the browser tab. |
| **Dashboard** | Run, Needs you, Pipeline, Library and answers, past runs and one Settings page for everything you can change (kept by Otium itself, checked before it is saved, with a diff, a reset to default and a history; keys and passwords only as stored or missing), at `http://127.0.0.1:6090`: start, stop or schedule a run, read the morning summary, approve held jobs, answer questions. |
| **Pacing** | Per-board caps over 24 hours, a run at any hour you choose, random gaps between actions, board stops after a warning, and rotation across boards, so a board does not see a bot. |
| **Keep going** | Optionally loops live runs with random pauses while the computer stays on, until you stop it. |
| **Accounts and mail** | Dedicated portal accounts with passwords in an encrypted vault; verification mails read over IMAP or Mailflare; employer replies move applications to Rejected or Interviewing. |
| **Acceptance run** | A whole night, and the user's morning, against a built-in mock application site, with a pass or fail per criterion. It is how an agent and model get *verified*. |

## Screenshots

The dashboard during a run against the built-in mock site (fictional postings, no real data).

<p align="center">
  <img src="docs/images/dashboard-tonight.png" alt="Run: the phases from warm up to report with the time each took, one bar of jobs by outcome, and a row per job" width="860">
</p>

<table>
  <tr>
    <td width="50%"><img src="docs/images/dashboard-needs-you.png" alt="Needs you: a job flagged for a CAPTCHA, with Resolve, Remove and Done"></td>
    <td width="50%"><img src="docs/images/dashboard-pipeline.png" alt="Pipeline: every application as a table, filtered by status from the bar above it"></td>
  </tr>
  <tr>
    <td align="center"><sub><b>Needs you</b>: what the agent handed back, and why</sub></td>
    <td align="center"><sub><b>Pipeline</b>: every application, filterable by status</sub></td>
  </tr>
</table>

## How it works

```text
  collect public postings ──► discovery ──► tailoring ──► overnight gate ──► applying ──► morning review
  (GitHub Actions, twice       filter,       CV + letter    release only      one job at    submitted, needs you,
   a day, or this Mac)         dedupe,       per job from   clean matches;    a time in     queued, replies
                               score         approved text  queue the rest    real Chrome
```

```text
                      ┌──────────────────── your Mac, 127.0.0.1 only ────────────────────┐
   agent (Hermes,     │   pipeline MCP server ── state (SQLite) ── CV and tracker tools   │
   Claude Code, ...) ─┼─► browser proxy (redacts secrets, blocks CAPTCHAs) ─► Chrome       │
                      │   review UI (dashboard) ◄── you, in a browser                     │
                      └───────────────────────────────────────────────────────────────────┘
```

The agent has no shell, files or web of its own while it works: it calls the pipeline's tools
and the browser through the proxy, nothing else. The pipeline holds the state, so a crashed
run resumes where it stopped and never submits twice. See the [architecture overview](docs/architecture.md).

## Requirements

- **macOS** (the launcher uses launchd, the Keychain and `caffeinate`)
- **Node.js 26 or newer** and **git**
- **Google Chrome**, plus Chromium for the PDFs and poppler (`init` offers to install what is missing)
- **An agent** to drive the night: [Hermes Agent](https://github.com/NousResearch/hermes-agent) (default),
  or Claude Code, Codex, Antigravity CLI or OpenCode
- **A model endpoint** for Hermes (any OpenAI-compatible endpoint, including a local model with a 64k context),
  or your own subscription with the other agents
- **A mailbox** for portal accounts: any IMAP address with plus addressing, or Mailflare (optional)

## Quick start

```bash
npm create otium
```

That clones Otium into `./otium` and starts the setup wizard. By hand:

```bash
git clone https://github.com/HarshVirani914/otium.git
cd otium
./otium init
```

`init` is a guided setup: it installs what is missing, makes your data folder from
[`examples/user-data`](examples/user-data), helps an agent interview you to write your approved
CV text, asks what you are looking for, sets up the mailbox, the model and the vault, and checks
everything. Run it again at any time; each step shows what is set and offers to keep it.
Secrets go to the macOS Keychain, never to a file. Every other setting is kept by Otium itself, in your data directory, and changed in the dashboard or with `otium settings`: nothing is edited in a YAML or env file.

The last step of `init` puts the `otium` command on your PATH (until then, run it as `./otium` in the checkout; `otium doctor` warns when it is missing). Run `npm create otium` again later to reopen the setup in the same checkout.

Then:

```bash
otium login        # sign in to the job boards once, in the agent's Chrome
otium start        # start the services
otium run dry      # a whole run, at any hour, that stops before every Submit
otium open         # the dashboard: what needs you, drafts, results
otium run live     # when the dry run looks right
otium schedule 08:30 live weekdays   # start a run by itself at that time on those days
otium quiet on     # silent mode: no notifications until `otium quiet off` (or set quiet hours)
otium settings set pipeline.caps.linkedin.applications 3   # any setting; the dashboard's Settings page shows them all
otium doctor       # check the setup, each problem with its fix
```

Do the dry run first and read the drafts. `otium help` lists every command. The setup by
hand is in [docs/setup/prerequisites.md](docs/setup/prerequisites.md).

### Is it running?

Bare `otium` shows a status line (`● running: pipeline, browser, review, hermes` or `○ stopped`), and `otium status` lists each service. `otium stop` stops everything and keeps your state; `otium run stop` stops only the running run. For a dot in the macOS menu bar, install [SwiftBar](https://swiftbar.app) (`brew install --cask swiftbar`), open it once to choose a plugin folder, then run `otium menubar install`. The dot is grey when stopped and orange when running, and its menu opens the dashboard, switches silent mode on or off, or stops the run or everything.

### Updating

```bash
otium update      # pull the newest Otium, reinstall packages and rebuild the dashboard if they changed
```

`otium doctor` warns when your copy is behind, or when the packages or the dashboard build are older than the code. Running services keep the old code until `otium stop` and `otium start`. `update` needs a git clone on `main` with no edits to tracked files; your data, your settings, `autopilot.env` and `runs/` are never touched.

## Use your own agent

Hermes is the default, not a requirement. Choose the agent in the dashboard (Settings) or let `init`
install Otium into the agents you already use.

| Agent | How it runs a night | Notes |
| --- | --- | --- |
| **Hermes Agent** | Started by the launcher or the dashboard, on your model endpoint | Default; the only one with a full acceptance pass |
| **Claude Code** | Headless from the dashboard, or from Claude Code itself with the plugin | Choose model and effort; only the pipeline and browser tools are allowed |
| **Codex** | Headless in a read-only sandbox, or from Codex itself | Choose model and effort |
| **Antigravity CLI** | You start the night in `agy` with the plugin installed | Not started headless: it would approve every tool |
| **OpenCode** | You start the night in OpenCode with the skills installed | Attended |

Details, install commands per platform and the attended guide: [docs/setup/own-agent.md](docs/setup/own-agent.md).
Running a local model: [docs/setup/local-models.md](docs/setup/local-models.md).

## Safety and what it will not do

- It **never solves a CAPTCHA** and **never logs in to a job board**; both go to you.
- It **never invents a fact**: sentences come from your approved library; a proposal for one
  application is flagged and held until you approve it when it matters.
- It **never writes a diversity or demographic answer** on your behalf.
- It **submits each application once**, with proof, and a crash cannot cause a second submission.
- The agent runs **contained**: no terminal, file, code or web tool, a browser only through a
  redacting proxy that uploads only staged files, read-only skills, and none of your secrets.
- Services listen on `127.0.0.1` only and refuse any request from a web page.
- You decide the volume: one batch per run, per-board caps over 24 hours, random gaps.

Read [SECURITY.md](SECURITY.md) for the trust model and how to report a vulnerability. Applying
automatically can breach a job board's terms of service; you are responsible for how you use it.

## Documentation

| | |
| --- | --- |
| [Documentation index](docs/index.md) | Every guide in one place |
| [The dashboard](docs/dashboard.md) | A tour of every page |
| [Architecture](docs/architecture.md) | The parts, the phases of a night, and the state |
| [Setup guides](docs/setup/prerequisites.md) | Prerequisites, mail, your own agent, local models, keep going |
| [Reference](docs/reference.md) | Every tool and phase in detail: discovery, tailoring, gate, applying, review, pacing |
| [Troubleshooting](docs/troubleshooting.md) and [FAQ](docs/faq.md) | Fixes for common problems, and common questions |
| [Acceptance run](docs/acceptance.md) and [verified list](docs/verified.md) | How an agent and model are checked |
| [Product spec](docs/spec/otium-v1.md) and [decision records](docs/adr) | Why it is built this way |

## Project layout

```text
src/            the pipeline: discovery, tailoring, gate, applying, review UI, CLI, accounts, pacing
web/            the dashboard (React, shadcn/ui)
runbooks/       one YAML runbook per application system
hermes/skills/  the run and apply skills every agent reads
examples/       a fictional user's data directory, to copy
scripts/        the launcher (scripts/otium.sh)
test/           node:test suites; the mock application site is in src/mock-site
docs/           guides, reference, decisions
```

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: it covers the
development setup, the conventions (TypeScript run directly by Node, targeted tests) and how to
add an adapter, a runbook or an agent. Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).
Report vulnerabilities privately, as [SECURITY.md](SECURITY.md) says.

## Credits

- The review UI (`web/`) is built with [shadcn/ui](https://github.com/shadcn-ui/ui)
  (MIT License, Copyright (c) 2023 shadcn; its component sources were added to
  `web/src/components/ui/` with the `shadcn` CLI and its `base-nova` style),
  [Base UI](https://github.com/mui/base-ui) (MIT License),
  [React and React DOM](https://github.com/facebook/react) (MIT License, Copyright (c)
  Meta Platforms, Inc. and affiliates), [Tailwind CSS](https://github.com/tailwindlabs/tailwindcss)
  and `@tailwindcss/vite` (MIT License, Copyright (c) Tailwind Labs, Inc.),
  [tw-animate-css](https://github.com/Wombosvideo/tw-animate-css) (MIT License),
  the graph's node and line pieces in `web/src/components/flow/`, adapted from
  [React Flow UI](https://reactflow.dev/ui) (MIT License, Copyright (c) webkid GmbH),
  with [React Flow](https://github.com/xyflow/xyflow) (MIT License) drawing the graph, the
  timeline in `web/src/components/reui/` from [ReUI](https://github.com/keenthemes/reui)
  (MIT License, Copyright (c) 2025 Keenthemes Inc),
  [class-variance-authority](https://github.com/joe-bell/cva) (Apache License 2.0),
  [cn](https://www.npmjs.com/package/cn) (MIT License),
  [Lucide](https://github.com/lucide-icons/lucide) icons (ISC License), the agent logos
  from [@lobehub/icons-static-svg](https://github.com/lobehub/lobe-icons) (MIT License; the
  marks belong to their owners and only name the agent), the
  [Geist](https://github.com/vercel/geist-font) font through Fontsource (SIL Open Font
  License 1.1), and built with [Vite](https://github.com/vitejs/vite) and
  `@vitejs/plugin-react` (MIT License) and TypeScript (Apache License 2.0). All are
  dependencies of `web/` only; the font is bundled, so the page loads nothing from
  elsewhere.

- `otium init` asks its questions with [Clack](https://github.com/bombshell-dev/clack)
  (`@clack/prompts`, MIT License, Copyright (c) 2025-Present Bombshell contributors); used as a dependency, no code
  copied. Its flow (one prompter seam, keep-or-change on a second run, a doctor with a fix
  per problem) follows the onboarding wizard of [OpenClaw](https://github.com/openclaw/openclaw)
  (MIT License); no code copied.

- The IMAP mailbox is read with [imapflow](https://github.com/postalsys/imapflow) (MIT
  License, Copyright (c) Postal Systems OÜ); used as a dependency, no code copied.

- The vault is encrypted with [age-encryption](https://github.com/FiloSottile/typage)
  (typage), BSD 3-Clause License, Copyright 2023 The age Authors; used as a dependency,
  no code copied.

- The runbook format in `runbooks/` (success detection, upload order, Submit-button and
  CAPTCHA notes per application system) is modelled on the site notes the AIHawk
  project published; no code or text was copied.

- The Greenhouse, Lever, Ashby, SmartRecruiters and Workday CXS adapters
  (`src/discovery/greenhouse.ts`, `lever.ts`, `ashby.ts`, `smartrecruiters.ts`,
  `workday.ts`) are ported from the scrapers of the same names in
  [kalil0321/ats-scrapers](https://github.com/kalil0321/ats-scrapers)
  (`src/ats_scrapers/scrapers/`), and the 403/429 backoff with `Retry-After` in
  `src/discovery/limiter.ts` follows its `fetch.py`. MIT License, Copyright (c) 2026
  Kalil Bouzigues.
- The Personio, Recruitee, Join, Workable, softgarden and d.vinci adapters are written
  new. Their endpoints were checked against the scrapers of
  [kalil0321/ats-scrapers](https://github.com/kalil0321/ats-scrapers) (MIT License,
  Copyright (c) 2026 Kalil Bouzigues), and the Join adapter (`src/discovery/join.ts`)
  follows the request pattern of its `join_com.py`: the company id from the company
  page, then the `publicJobs` GraphQL query.
- The Anlagen PDF is merged with [pdf-lib](https://github.com/Hopding/pdf-lib) (a
  dependency, no code copied), MIT License, Copyright (c) 2019 Andrew Dillon.
- The Bundesagentur client (`src/discovery/bundesagentur.ts`) is written new from the
  OpenAPI description in [bundesAPI/jobsuche-api](https://github.com/bundesAPI/jobsuche-api)
  (no licence stated; its description was read, no code was copied).
- The Germany location signals in `search.yml` (`locations.inside`, imported into the settings) come from
  [ashishtiwari03/work-in-germany](https://github.com/ashishtiwari03/work-in-germany)
  (`config.yml`), MIT License, Copyright (c) 2026 Ashish Tiwari.
- The place list and country codes in `data/geonames/` are built by
  `scripts/build-places.ts` from [GeoNames](https://www.geonames.org) `cities500.txt`
  and `countryInfo.txt`, licensed under
  [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). `data/geonames/README.md`
  records the download.
- The titles, exclusions and Greenhouse boards in `search.yml` were seeded from the
  `portals.yml` of [career-ops](https://github.com/santifer/career-ops), MIT License,
  Copyright (c) 2026 Santiago Fernández de Valderrama.
- The registry seed lists in `registry/seeds/` are copies of the `ats-companies` CSVs
  of [kalil0321/ats-scrapers](https://github.com/kalil0321/ats-scrapers) (MIT License,
  Copyright (c) 2026 Kalil Bouzigues; its lists draw on
  [latmay/ats-career-page-urls](https://huggingface.co/datasets/latmay/ats-career-page-urls),
  CC BY 4.0) and the `config.yml` of
  [ashishtiwari03/work-in-germany](https://github.com/ashishtiwari03/work-in-germany)
  (MIT License, Copyright (c) 2026 Ashish Tiwari). `registry/seeds/README.md` records
  the commits and provenance.
- Further Greenhouse boards in `search.yml` were found by scanning the board lists of
  [ashishtiwari03/work-in-germany](https://github.com/ashishtiwari03/work-in-germany)
  (`config.yml`) and [kalil0321/ats-scrapers](https://github.com/kalil0321/ats-scrapers)
  (`ats-companies/greenhouse.csv`), both MIT License.
- The CV commands in `src/cv/` (fit check, selection, truth check, build, ATS check,
  tracker and provisional items) and their templates and styles are ported to TypeScript
  from the `cv/` scripts of the author's private Resumes repository, by the same author,
  under this repository's MIT License. The CV and letter styles embed the
  [Figtree](https://github.com/erikdkennedy/figtree) and
  [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) fonts (SIL Open Font
  License 1.1). PDFs are printed with [Playwright](https://github.com/microsoft/playwright)
  (Apache License 2.0) and templates rendered with
  [Nunjucks](https://github.com/mozilla/nunjucks) (BSD 2-Clause License).

## License

MIT, see [LICENSE](LICENSE).

## License

MIT, see [LICENSE](LICENSE).
