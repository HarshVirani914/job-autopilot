# Reference

The detailed reference for every part of Otium: the pipeline's tools, each phase of a
night, and how it runs on the Mac. For a first read start with the [README](../README.md) and the
[documentation index](index.md); this page is what to look up afterwards.

## Getting started

You need a Mac with [Node 26](https://nodejs.org) (`brew install node`) and git. Then:

```bash
git clone https://github.com/HarshVirani914/otium.git
```

```bash
cd otium
```

```bash
./otium init
```

`init` asks its questions in the terminal and sets up everything a night needs. Run it
again at any time: each step shows what is set and offers to keep it, and
`./otium init <step>` runs one step.

| Step | What it does |
| --- | --- |
| `tools` | Finds what is missing (Google Chrome, Chromium for the PDFs, poppler, age, Hermes Agent, terminal-notifier) and installs it with Homebrew or its installer, when you say yes |
| `data` | Makes your user data directory from [`examples/user-data`](../examples/user-data), or uses one you have, and points `AUTOPILOT_DATA` at it |
| `you` | Your name, country and city, how employers reach you, and (if you choose) the address, nationality and date of birth some forms ask for |
| `cv` | Starts an AI agent you have (Claude Code, Codex, Gemini CLI, Hermes, OpenCode) that reads your CV and interviews you to write your experience, story cards and approved CV text ([`docs/agents/profile-interview.md`](agents/profile-interview.md)); or you edit the files yourself |
| `search` | What you are looking for: kinds of jobs, titles, and the salary for each kind (optional; an empty one is left for you on the form) |
| `mail` | The mailbox for portal accounts: Gmail, iCloud, Fastmail, Outlook, GMX or any IMAP server with a plus address, Mailflare, or none ([`docs/setup/mail.md`](setup/mail.md)); signs in to check it |
| `model` | The OpenAI-compatible model endpoint: lists its models to pick from and calls one to check it |
| `passwords` | Makes the vault key and stores your portal password in the vault |
| `nights` | Sends a test notification (so macOS asks to allow them) and offers a run by itself at a time and on the days you choose |
| `finish` | Offers `npm link` (so `otium` works anywhere) and the automatic start, then checks everything |

Secrets (the model key, the mailbox password, the vault key) go to the macOS Keychain,
never to a file; the settings go to Otium's settings store (see [Settings](#settings)). Then:

```bash
otium login        # with the services stopped: sign in to the job boards once
otium start        # start the services
otium run dry      # a whole night that stops before every Submit
otium open         # the dashboard: what needs you, drafts, results
otium run live     # when the dry run looks right
otium doctor       # check the setup again, each problem with its fix
```

`otium help` lists every command; `start`, `stop`, `run` and `status` hand over
to [`scripts/otium.sh`](#running-on-the-mac). The manual setup, step by step, is in
[`docs/setup/prerequisites.md`](setup/prerequisites.md), and the CV commands work on
their own without any agent:

```bash
AUTOPILOT_DATA=user node src/cv/main.ts fit applications/<a job folder>
```

## Settings

Every setting Otium has lives in one place, its settings store: the `otium.db` of your user data
directory (the file the tracker uses; why it is there and not in the run's state database is in
[ADR 0002](adr/0002-settings-in-the-user-database.md)). Nothing is edited in a file. You change a setting in
the dashboard (Settings, a section per topic) or with `otium settings`; the pipeline server, discovery, the
review UI and the launcher read them from the store, and a change to anything but a restart-only setting
applies from the next call.

- **Checked as the pipeline checks.** A value is checked by the same schema the pipeline loads its configuration
  with (for example the four scoring weights must add up to 1, and the longest pause may not be shorter
  than the shortest). A save that would add a problem is refused whole, naming it, and saves nothing; the
  dashboard shows each message beside the setting while you type, and lists what would change (old value
  to new) before you save.
- **Reset and history.** Reset puts a setting back to its default; every change keeps its old value, when it was
  made and by what (`dashboard`, `cli`, `init` or `import`): Settings, Changes, or `otium settings history`.
- **Defaults.** Only what you set is stored, so a new release's default reaches every setting you never touched.
- **Restart.** The settings marked below as needing a restart (the model endpoint and the mailbox) are read when the
  services start; the dashboard says so after the save. Everything else applies from the next call.
- **The first start** imports `search.yml`, `pipeline.yml`, `companies.yml` and `autopilot.env` once, leaves the files as they are, and
  from then on ignores them (a value you had already set stays). `otium settings import [file ...]` reads one again;
  `otium settings export [folder]` writes the four files out for sharing or backup, without a secret. The values
  of `autopilot.env` the store keeps are the model, mailbox and agent ones; `AUTOPILOT_DATA` and the other
  folders stay in `autopilot.env` or the environment, since the store is found through them. A variable already set in the
  environment of a command wins over the stored value for that command.
- **Services get them as environment variables.** `scripts/otium.sh` asks `otium settings env` for the stored
  settings that are environment variables (`AUTOPILOT_AGENT`, `AUTOPILOT_MODEL_API`, `AUTOPILOT_IMAP_HOST`, ...) and
  exports those not already set; the pipeline server and the review UI also fill what is still unset from the store.
- **`otium settings`**: `list [topic]` (a `*` marks what you set), `get KEY`, `set KEY VALUE...` (a list is one
  word per entry or comma-separated; `on`/`off` for a switch; `none` for no limit; JSON for the company boards),
  `reset KEY`, `history [KEY]`, `import`, `export`, `env`.
- **Agents read, never write.** `get_settings` (optionally one `topic` or `key` prefix) returns the settings
  with their defaults and whether you set them. No tool changes a setting: an agent may not raise its own
  caps, change its pacing or model, or touch a secret; those need you, in the dashboard.

### Keys and passwords (the Keychain)

Secrets are not settings and are never in the store, a file or the dashboard's answers. They live in the login
Keychain, written with `security -i` on standard input so they never appear on a command line, and the
dashboard (Settings, Keys and passwords) and `otium secrets status|set ID|delete ID|rotate ID` show only
**stored** or **missing**.

| Id | Keychain item | Notes |
| --- | --- | --- |
| `model-key` | `otium.model` | Typed in. Read when the services start. |
| `imap-password` | `otium.imap` | Typed in (Gmail needs an app password). |
| `mailflare-key` | `otium.mailflare` | Typed in. |
| `vault-key` | `otium.vault` | Made by `scripts/keychain-setup.sh vault`. The vault itself, `runs/vault.age`, stays a file and the key cannot be replaced or deleted from here: the vault would be locked. |
| `pipeline-token` | `otium.pipeline-token` | Made once (`otium secrets ensure`, run by `otium start`; a `runs/services/pipeline.token` of an earlier version is moved in and removed) and exported as `AUTOPILOT_PIPELINE_TOKEN` by the launcher. **Rotate** makes a new one: restart the stack, then the Hermes gateway once, since it keeps the token it first read. |

An agent you connect by hand reads the token once with
`security find-generic-password -a "$USER" -s otium.pipeline-token -w`.

### The settings

Defaults are those of a store with nothing set. Topics are the dashboard's.

### What to look for

| Key | Default | What it does |
| --- | --- | --- |
| `search.titles.en` | (none) | Titles and topics (English). A posting is kept only when its title names one of these. Each entry must start a word; entries of three letters or fewer must be the whole word. |
| `search.titles.de` | (none) | Titles and topics (German). The same for German postings. A German compound needs its own entry. |
| `search.exclusions` | (none) | Excluded words. A posting whose title contains one of these as a whole word is dropped. |

### Places and language

| Key | Default | What it does |
| --- | --- | --- |
| `search.locations.inside` | Germany, Deutschland | Places inside the search area. A posting in one of these places is inside the search area; one tied to another place is dropped. At least one. |
| `search.locations.remote_open_to` | EMEA, Europe, European Union, EU, DACH, ... | Regions a remote job may be open to. A remote role may name one of these and still pass. |
| `search.freshness_days` | 30 | Freshness (days). Postings older than this are dropped; younger ones score from 1 (today) to 0 (the window's end). |
| `search.german.max_level` | native | Highest German level a posting may ask for. A posting asking for more is dropped (only when the requirement was read with confidence of at least 0.7). |

### Job boards

| Key | Default | What it does |
| --- | --- | --- |
| `search.job_boards.sites` | linkedin, xing, stepstone, indeed | Boards the browser reads. Which of linkedin, xing, stepstone, indeed the logged-in browser reads. Each is read under its own caps. |
| `search.job_boards.keywords` | (none) | Searches. What to search for on each board, one search per entry. Empty reads no board. |
| `search.job_boards.location` | Deutschland | Place. Where the boards search. |
| `search.job_boards.posted_within_days` | 7 | Posted within (days). How old a posting may be on the boards. |
| `search.job_boards.searches` | [] | Saved searches (new core). The searches the new core reads per portal: a list of { site, keywords, location, on }. Until set, every search above on every board. Edit them on the Sources page. |
| `search.route_board_jobs` | false | Follow board jobs to the employer. Selection follows each top board job to its application form first, so only jobs that can be applied to are tailored. |

### Company boards

| Key | Default | What it does |
| --- | --- | --- |
| `search.sources` | (none) | Company boards. The boards read when discovery is not given any: a list of { system, board, company? }. |
| `search.bundesagentur.keywords` | (none) | Bundesagentur searches. What to search for at the Federal Employment Agency. A + or @ is not allowed. |
| `search.bundesagentur.places` | (none) | Bundesagentur places. Each search also runs in each of these places. |
| `search.bundesagentur.radius_km` | none | Bundesagentur radius (km). How far around each place. Empty uses the service's own. |
| `search.bundesagentur.germany_wide` | false | Bundesagentur: all of Germany. Also run each search across Germany. |
| `search.bundesagentur.max_pages` | 2 | Bundesagentur pages per search. Result pages read per search at most. |
| `search.registry.prune_after` | 3 | Prune a board after (days). Separate days a registry board must be not found in a row before it is dropped. |
| `search.registry.validate_limit` | 50 | Boards validated per call. Registry boards validate_registry reads per call when it is given no limit. |
| `companies.companies` | (none) | Companies added by hand. A list of { system, board, company?, note? } read like any registry board. |

### Scoring and selection

| Key | Default | What it does |
| --- | --- | --- |
| `search.batch_size` | 15 | Jobs a run. How many jobs a run selects, tailors and applies to. |
| `search.early_select_score` | none | Choose early at score. A job scoring at least this is selected as soon as it is scored, while discovery still reads. Empty selects only at the end. |
| `search.shares.portals` | 70 | Share of the batch: Job portals. Each kind of source fills its share of the batch with its best jobs first; slots it cannot fill go to the next best jobs. Only the kinds a run reads count. |
| `search.budgets.portals` | none | Budget a run: Job portals. The most fresh postings a run takes from this kind. Empty has no limit. |
| `search.shares.agency` | 20 | Share of the batch: Agentur für Arbeit. Each kind of source fills its share of the batch with its best jobs first; slots it cannot fill go to the next best jobs. Only the kinds a run reads count. |
| `search.budgets.agency` | none | Budget a run: Agentur für Arbeit. The most fresh postings a run takes from this kind. Empty has no limit. |
| `search.shares.company_boards` | 10 | Share of the batch: Company boards. Each kind of source fills its share of the batch with its best jobs first; slots it cannot fill go to the next best jobs. Only the kinds a run reads count. |
| `search.budgets.company_boards` | none | Budget a run: Company boards. The most fresh postings a run takes from this kind. Empty has no limit. |
| `search.scoring.weights.must_haves` | 0.5 | Weight: must-haves. The four weights must add up to 1. |
| `search.scoring.weights.role_type` | 0.25 | Weight: kind of role. The four weights must add up to 1. |
| `search.scoring.weights.freshness` | 0.15 | Weight: freshness. The four weights must add up to 1. |
| `search.scoring.weights.angle` | 0.1 | Weight: angle. The four weights must add up to 1. |
| `search.scoring.role_type.student` | 1 | Score of a student role. What a working-student or internship role scores as the kind of role. |
| `search.scoring.role_type.full_time_after_study` | 0.8 | Score of a full-time role after study |
| `search.scoring.role_type.other` | 0.6 | Score of any other role |
| `search.scoring.must_haves.also_covered` | (none) | Skills your CV covers. Requirements a posting may name that your CV covers beyond the obvious. |
| `search.scoring.must_haves.known_terms` | (none) | Skills you do not have. Requirements that count against a posting when it names them. |
| `search.scoring.angles.full_at` | 6 | Angle matches for a full score |
| `search.scoring.angles.keywords` | {} | Angles. A map from an angle's name to the words that show it. |
| `search.dedupe.title_similarity` | 0.75 | Title similarity for duplicates. Two postings of one company with titles at least this alike are one job. |

### Dealbreakers and match

| Setting | Default | What it does |
|---|---|---|
| `search.dealbreakers.work_permit` | on | Dealbreaker: work permit. Reject a posting tied to a country outside the search area. |
| `search.dealbreakers.location` | on | Dealbreaker: place or relocation. Reject a posting your profile's work mode or willingness to relocate rules out. |
| `search.dealbreakers.german` | on | Dealbreaker: German level. Reject a posting that clearly asks for more German than your highest level. |
| `search.dealbreakers.enrolment` | on | Dealbreaker: enrolment. Reject a student role that would run past the end of your enrolment. |
| `search.dealbreakers.max_hours` | empty | Dealbreaker: most weekly hours. Reject a posting that asks for more hours a week than this. Empty rejects none for its hours. |
| `search.match.apply_from` | 80 | Apply from this match (%). A tailored job matching at least this goes on without asking. |
| `search.match.ask_from` | 60 | Ask from this match (%). A job from here up to the apply band waits for your yes. |
| `search.match.gap_tolerance` | 2 | Must-haves a job may miss. A job missing more than this is never applied to without asking. |

These settings are the new core's. Outside what you search for (titles, excluded words,
freshness), only a dealbreaker rejects a posting there; a start date rejects nothing.

A tailored job's match is its must-have coverage (a partially covered one counts half), the
kind of role and the angle, weighted by `search.scoring.weights` without freshness. The gate
decides by it:

- At or above `apply_from` and within the gap tolerance: the job goes on, unless a check or a
  new sentence holds it.
- Below `ask_from` and missing more must-haves than tolerated: the job is skipped.
- Anything else waits for you.
- A fit check that says skip ends the job only when it names one of your dealbreakers;
  otherwise you are asked.

### Discovery limits

| Key | Default | What it does |
| --- | --- | --- |
| `search.discovery_budget_minutes` | 75 | Reading time (minutes). How long a discovery read may take; sources not read by then carry over to the next run. |
| `search.rate_limit.concurrency` | 2 | Requests at once per host |
| `search.rate_limit.requests_per_second` | 2 | Requests a second per host |
| `search.rate_limit.max_attempts` | 3 | Attempts per request |
| `search.rate_limit.base_delay_ms` | 2000 | First retry delay (ms) |
| `search.rate_limit.max_delay_ms` | 30000 | Longest retry delay (ms) |
| `search.rate_limit.timeout_ms` | 30000 | Request timeout (ms) |
| `search.rate_limit.parallel_boards` | 4 | Boards read at once. Boards on different hosts are read at once; boards sharing a host are read in turn. |
| `search.rate_limit.details_max_age_days` | 7 | Reuse a detail for (days). How long a SmartRecruiters or Workday detail is reused before it is read again. |

### A run

| Key | Default | What it does |
| --- | --- | --- |
| `pipeline.max_rounds` | 4 | Search rounds. Discovery rounds a run may have: once applying drains a round, the next reads the boards again. |
| `pipeline.tracker.follow_up_days` | 14 | Follow up after (days). An application with no reply and no follow-up date asks for one after this many days. |
| `pipeline.timezone` | Europe/Berlin | Time zone. The time zone clock times (a daily start, quiet hours) are read in. |

### Gate

| Key | Default | What it does |
| --- | --- | --- |
| `pipeline.approval.new_system` | ask | First time through an application system. The first application through a system Otium has not applied through before. |
| `pipeline.approval.ask_band` | ask | Match in the ask band. A job whose match is below the apply band. |
| `pipeline.approval.new_text` | apply | Letter with new text. A cover letter using a sentence proposed for this application. |
| `pipeline.approval.watch_list` | ask | Company on the watch list. A job at one of the companies you watch. |
| `pipeline.approval.watched_companies` | none | Watch list. Companies you want a say about. Legal forms such as GmbH are ignored. |
| `pipeline.approval.company_system` | apply | Route: application system. A job applied for through an application system Otium has a runbook for. |
| `pipeline.approval.company_page` | apply | Route: company's own page. A job applied for on a page no runbook covers. |
| `pipeline.approval.always` | off | Ask before every application. |

The new core's switches. Each case is `apply` (the job goes on), `ask` (it waits for your yes)
or `never` (Otium never applies; the job is yours to apply by hand, or to drop). The strictest
matching switch wins and the job says which case it was. A new system is asked about once the
documents are staged; the other cases right after tailoring. A change also holds jobs already
staged. Only you can change these: agents read settings. Jobs on job boards are always applied
to by hand in the new core. `pipeline.approval.new_system` was an on/off setting: on reads as
`ask`, off as `apply`.

### Caps and pacing

| Key | Default | What it does |
| --- | --- | --- |
| `pipeline.caps.linkedin.views` | 40 | linkedin: job pages. The most job pages on linkedin in any 24 hours. Empty means no cap. |
| `pipeline.caps.linkedin.searches` | 16 | linkedin: search pages. The most search pages on linkedin in any 24 hours. Empty means no cap. |
| `pipeline.caps.linkedin.applications` | 5 | linkedin: applications. The most applications on linkedin in any 24 hours. Empty means no cap. |
| `pipeline.caps.xing.views` | none | xing: job pages. The most job pages on xing in any 24 hours. Empty means no cap. |
| `pipeline.caps.xing.searches` | none | xing: search pages. The most search pages on xing in any 24 hours. Empty means no cap. |
| `pipeline.caps.xing.applications` | 5 | xing: applications. The most applications on xing in any 24 hours. Empty means no cap. |
| `pipeline.caps.stepstone.views` | none | stepstone: job pages. The most job pages on stepstone in any 24 hours. Empty means no cap. |
| `pipeline.caps.stepstone.searches` | none | stepstone: search pages. The most search pages on stepstone in any 24 hours. Empty means no cap. |
| `pipeline.caps.stepstone.applications` | 10 | stepstone: applications. The most applications on stepstone in any 24 hours. Empty means no cap. |
| `pipeline.caps.indeed.views` | none | indeed: job pages. The most job pages on indeed in any 24 hours. Empty means no cap. |
| `pipeline.caps.indeed.searches` | none | indeed: search pages. The most search pages on indeed in any 24 hours. Empty means no cap. |
| `pipeline.caps.indeed.applications` | 10 | indeed: applications. The most applications on indeed in any 24 hours. Empty means no cap. |
| `pipeline.pacing.min_gap_seconds` | 20 | Shortest pause (seconds). After an action on a site the next waits a random gap between the shortest and the longest. |
| `pipeline.pacing.max_gap_seconds` | 60 | Longest pause (seconds). Not less than the shortest. |

### Notifications

| Key | Default | What it does |
| --- | --- | --- |
| `pipeline.notifications.silent` | false | Silent. Nothing notifies you until you turn this off; what happened is told once afterwards. |
| `pipeline.notifications.quiet_hours.enabled` | false | Quiet hours. Stay silent between two clock times every day. |
| `pipeline.notifications.quiet_hours.start` | 23:00 | Quiet hours from. HH:MM in your time zone; the hours may wrap past midnight. |
| `pipeline.notifications.quiet_hours.end` | 08:00 | Quiet hours until. HH:MM; must differ from the start. |

### Portal accounts

| Key | Default | What it does |
| --- | --- | --- |
| `pipeline.accounts.address` | (empty) | Address for portal accounts. In the mailbox the pipeline reads, for example you+jobs@gmail.com. Empty makes no accounts. |
| `pipeline.accounts.reserve` | none | Reserve address. For a portal that blocks the first. Empty has none. |

### Agent

| Key | Default | What it does |
| --- | --- | --- |
| `agent.kind` | hermes | Agent. The agent Start, Resume and Apply now run in. |
| `agent.model` | (empty) | Agent model. For Claude Code or Codex; empty is the agent's own default. |
| `agent.effort` | (empty) | Agent effort. For Claude Code or Codex; empty is the agent's own default. |
| `agent.command` | (empty) | Agent command. The command the agent starts with, when not on the usual path. |

### Model

| Key | Default | What it does |
| --- | --- | --- |
| `model.api` | (empty) | Endpoint. An OpenAI-compatible endpoint. The key is in the Keychain. Needs a restart. |
| `model.models` | (none) | Models. Tried in this order. Needs a restart. |
| `model.vision_models` | (none) | Vision models. Models that read screenshots, tried in this order. Needs a restart. |

### Mailbox

| Key | Default | What it does |
| --- | --- | --- |
| `mail.provider` | (empty) | Mailbox. Empty chooses IMAP when its host is set, else Mailflare. Needs a restart. |
| `mail.imap_host` | (empty) | IMAP host. The password is in the Keychain. Needs a restart. |
| `mail.imap_user` | (empty) | IMAP user. Needs a restart. |
| `mail.imap_port` | 993 | IMAP port. Needs a restart. |
| `mail.mailflare_url` | (empty) | Mailflare address. The key is in the Keychain. Needs a restart. |


## Pipeline MCP server

A TypeScript (strict) MCP server that owns the run state. Agents drive a run only
through its tools:

| Tool | What it does |
| --- | --- |
| `start_run` | Start a run in phase `warm-up`; `dry_run: true` stops before every final Submit; `apply_only: true` (Apply now) starts a live run in phase `applying` for the approved and handed-back jobs only |
| `get_status` | The latest run (phase, status, dry-run flag) and the state of each job |
| `stop_run` | Halt the open run; its phase and jobs are kept |
| `resume_run` | Continue the open run from its saved phase |
| `complete_phase` | Mark the current phase done and move to the next; after `reporting` the run is finished |
| `run_discovery` | In `discovery`: fetch job boards (default: the company boards in the search settings plus the registry's manual and discovered boards) through the per-host limiter, or take them from a collected set at most 12 hours old; store their postings and add them as jobs; skip what the tracker has, filter with the reason, score the rest; add boards named in apply URLs to the registry |
| `import_registry` | Read the vendored seed lists and the companies you added by hand into the company registry, each board with the lists that name it |
| `validate_registry` | Read registry boards to mark them live or dead; prune a board not found on `prune_after` separate days |
| `get_registry` | Counts per status and source, and the registry entries matching a filter |
| `start_discovery` | In `discovery`: read the default sources in the background and return at once; boards are stored, scored and (with `early_select_score`) selected as they come in; stops at `discovery_budget_minutes` |
| `get_discovery` | Progress of the background discovery read: state, sources read and left, jobs added and selected, errors, sources carried over |
| `select_jobs` | In `selection`: keep the top N discovered jobs by score (default: `batch_size` in the search settings) as `selected`, skip the rest. With `route_board_jobs`, a top job found on a job board is listed under `routing` instead, and the rest stay as spares until every route is done (#108) |
| `drop_job` | Removes a discovered or selected job from the run with a kept reason: kind `already-applied` (with evidence; the tracker gets an Applied row so later runs skip it), `posting-closed`, `no-way-to-apply` or `duplicate` (with `kept_job_id`). `detail` needs at least 30 characters; a job being a poor fit is not a reason. Refused for jobs already drafting or later, and after 8 drops in one run |
| `next_route` | In `selection`, with `route_board_jobs` (#108): the best top job found on a job board whose application form is not known yet, for the browser agent to follow there; tops the batch up from the spares when a job had no way to apply; `done` when the batch is complete |
| `record_route` | In `selection`: read the page in the agent's tab (through its own browser session) for the job `next_route` handed out: `page` keeps the employer's own job description for tailoring, `found` selects the job on its application page (refused on a page with no form yet), `none` skips it with the reason |
| `next_job` | In `tailoring` (or from `discovery` on, in the pipelined run): hand the calling agent the best-scored selected job (it moves to `drafting`), or the one it already holds |
| `record_job_posting` | Write the job's `job_posting.md`: the agent's front matter, the intake answers defaulted, the posting text |
| `run_cv` | Run the CV command `fit`, `select`, `check-truth`, `build` or `ats-check` (`src/cv`) on the job's folder; return the exit code, output and files |
| `build_application` | After `record_fit`: run `select`, `check-truth`, `build` and `ats-check` in one call, stopping at the first failure; output only for the failed command |
| `record_fit` | Write the agent's fit rows and verdict into `fit.md` and record each must-have's final status |
| `propose_provisional` | Add a sentence for this one application to `library/provisional.yml`, classed critical or not |
| `finish_draft` | Move the draft to `drafted` (every command passed, in order) or `failed` with the reason |
| `get_draft` | What tailoring recorded for a job: agent, folder, front matter, fit, command runs, proposals |
| `gate_jobs` | In `tailoring` or `applying` (or from `discovery` on): release each drafted job that passes the overnight rule, queue the rest for the user with the reasons and write them to the tracker as `Queued` |
| `stage_documents` | For a released job: stage its uploads by `documents.yml`, merge them into one Anlagen PDF, and return the approved letter text |
| `lookup_answer` | Answer a screening question from `answers.yml` (exact or normalised match), "Prefer not to say" for an optional diversity question the bank does not cover, or `unknown` |
| `get_personal_field` | A personal form field from the profile's `application_details`; date of birth only when required |
| `record_form_value` | In `applying`: record a value written into a job's form with its source, reference and confidence |
| `classify_landing` | In `applying`, for a job-board posting: read the page its apply button led to (through the agent's own browser session) and switch the job to that page's runbook, the board's own form (`board-form`, under the board's cap), LinkedIn's Easy Apply (`linkedin-easy-apply`, when it is the posting's only way to apply, under LinkedIn's cap), or flag it for the user (a login wall, an unusual-activity notice). A page with no form yet is refused, and the agent follows it further (#108) |
| `get_form_values` | The values recorded for a job's form, with their provenance |
| `use_site` | Count one job-page view or application on LinkedIn, XING, StepStone or Indeed against the night's cap and pacing; refused when either says no or the site is stopped |
| `report_site_warning` | Stop a job board for the rest of the night after a warning, checkpoint, verification prompt or login wall |
| `get_board_searches` | The job boards to read tonight, the search pages to open on each, and each board's budget and stop |
| `record_board_postings` | In `discovery`: store the postings read on one job board as jobs, with where each is applied to (company page, the board, or by hand) |
| `get_site_limits` | Each job board's counts over the last 24 hours, caps, stop and next allowed time |
| `get_run_timings` | Wall-clock times per stage of the latest run: phases, discovery reads, first and last job per state, time to a full batch of drafts |
| `wait` | Wait up to 300 seconds without touching anything, for an agent told to ask again later |
| `get_model_status` | The model controller: up or down, proxy URL, parallelism limit, median latency, warm-up and outage |

Phases: `warm-up`, `discovery`, `selection`, `tailoring`, `applying`, `reporting`.
Job states: `discovered`, `filtered`, `selected`, `drafting`, `drafted`, `released`,
`queued`, `applying`, `needs-you`, `submitted`, `failed`, `skipped`.

State lives in SQLite (`node:sqlite`) at `AUTOPILOT_STATE_DB` (default
`runs/state.db`), so a restarted server picks up where it stopped.

### Discovery

Each adapter normalises postings into one job shape: stable id (a hash of the source
and the source's own posting id), source, board, company, title, location,
description, posted date, apply URL, first seen, last seen and content hash.

| System | Board | Read from |
| --- | --- | --- |
| `greenhouse` | board token (`celonis`) | `GET /v1/boards/{board}/jobs?content=true`, following `page` |
| `lever` | slug (`acme`), or `https://jobs.eu.lever.co/{slug}` for the EU region | `GET /v0/postings/{slug}?mode=json`, 100 at a time by `skip` |
| `ashby` | job board name | `GET /posting-api/job-board/{name}`, one response; unlisted postings skipped |
| `smartrecruiters` | company identifier | `GET /v1/companies/{id}/postings`, 100 at a time by `offset`, plus one detail per posting for the description |
| `workday` | careers URL `https://{company}.wdN.myworkdayjobs.com/{site}` | `POST /wday/cxs/{company}/{site}/jobs`, 20 at a time, plus one detail per posting; reposts of one requisition are one posting |
| `personio` | account name (`acme` of `acme.jobs.personio.de`) | `GET https://{account}.jobs.personio.de/xml`, one XML feed |
| `recruitee` | account name (`acme` of `acme.recruitee.com`) | `GET https://{account}.recruitee.com/api/offers/`, one response; offers not published or past their closing date skipped |
| `join` | company slug (`acme` of `join.com/companies/acme`) | `GET /companies/{slug}` for the company id, then `POST /candidate-api/graphql` (`publicJobs`), 100 at a time; jobs not online skipped |
| `workable` | account name (`acme` of `apply.workable.com/acme`) | `GET /api/v1/widget/accounts/{account}?details=true`, one response; a job listed once per location is one posting |
| `softgarden` | account name (`acme` of `acme.career.softgarden.de`) | `GET https://{account}.career.softgarden.de/jobs.feed.json`, one schema.org feed; postings past `validThrough` skipped |
| `dvinci` | account name (`acme` of `acme.dvinci-hr.com`) | `GET https://{account}.dvinci-hr.com/jobPublication/list.json`, one response; publications past their end date skipped |
| `bundesagentur` | a search: `{keywords}` (all of Germany) or `{keywords} @ {place} +{radius}km` | `GET /pc/v6/jobs` (v4 `/pc/v4/app/jobs` when v6 fails), 100 at a time by `page`, plus `GET /pc/v4/jobdetails/{base64(refnr)}` for titles the search keeps |

Lever, Ashby and Workday give no company name, only the board slug; a source in
the search settings (`search.sources`, or `run_discovery`) can add `company: "Name"`, which replaces what the
source says, so the tracker and cross-source merging match. Personio names the
company only where the account sets a subcompany.

All of these are read without an API key or login. Workable is read from the JSON
behind its careers widget, not from its XML feed: that feed is one file with the jobs
of every Workable customer (more than 600 MB), so it cannot be read per company.
softgarden's and d.vinci's public lists were confirmed on 2026-11-15 (issue #9).

The Bundesagentur Jobsuche API is unofficial: it is read with the public client id
(`X-API-Key: jobboerse-jobsuche`), at low volume, and a search that fails is reported
with its error without failing the run. Its searches come from the `bundesagentur`
settings (`search.bundesagentur.*`): each keyword in each place within `radius_km`, and each keyword
across Germany with `germany_wide`, for jobs and internships published within
`freshness_days`, at most `max_pages` pages each. When the v6 search fails, the v4
search is used for it and for the rest of the run's searches. A detail is read only
for a title that passes the search titles and exclusions, and is reused like a
SmartRecruiters or Workday detail. A posting that allows home office is marked
hybrid; its posted date is its latest publication (a role still open is re-published),
and the apply URL is the posting's external page when it names one, else its
page on arbeitsagentur.de. Checked against the live API on 2026-11-15 (issue #10):
v6 search and v4 details answer; v4 search and v3 details answer 403.

An entry that cannot be normalised is reported in the board's `rejected` list with
the reason. A board that cannot be read completely reports an `error`; postings read
before it are kept, but nothing is marked removed. Where a description needs a
detail request (SmartRecruiters, Workday), a detail that answers 404 leaves the
listing's fields, and any other failed detail leaves the posting out, so no job is
evaluated on half its text.

**Rate limiting.** Every request goes through a per-host limiter, set by `search.rate_limit.*`
(Settings, Discovery limits): at most `concurrency` requests at once and `requests_per_second`
per host. A 403 or 429 is retried after a backoff (`Retry-After` when the host sends
one, else the base delay doubled per attempt, capped) that holds back every request
to that host. A bot wall (a challenge page, or HTML where the API answers JSON) stops
the host for the rest of the run: later boards on it report the stop without a
request. The next run starts with every host open. The stop is kept in the server's
memory, so a server restart in the middle of a run opens the hosts again.

Up to `parallel_boards` boards on different hosts are read at once; boards on one
host are read in the order given, and results are stored in that order whatever
order the fetches finish in. A SmartRecruiters or Workday detail is reused for
`details_max_age_days` (default 7) while the posting is still listed with the same
title, so a nightly run spends one detail request per new or due posting rather
than one per posting.

What is searched and how it is scored lives in the `search.*` settings
(Settings, What to look for and the topics after it; the shipped [`search.yml`](../search.yml) is what the first start imports): titles in English and German, title
exclusions, the search area and remote rules, the freshness window, the highest
German level, sources, score weights and the batch size. It was seeded from the
career-ops `portals.yml` and the profile's logistics, and is read on every call.

For each posting, `run_discovery`:

1. **Merges cross-source duplicates.** Postings with the same normalised company,
   title and city are one job, listed with every source. The job keeps the id of the
   posting seen first, across runs.
2. **Skips what the tracker has.** A posting at a company in the tracker
   (`otium.db` in the user data directory, read-only here)
   with the same apply URL, or the same or a near-duplicate role, is `skipped`. A
   different team at the same company is kept.
3. **Applies the hard filters**, each with its reason: search titles and exclusions,
   freshness, location (roles tied to a place outside Germany; places the search settings do
   not name are looked up in a GeoNames place list in `data/geonames/`, so a small
   German town passes and a foreign city, country or country code such as "IT - Roma"
   is filtered), on-site rules (remote preference, relocation), start date, study end,
   and German above B2. The
   German parser reads CEFR levels and German or English phrasing ("verhandlungssicher",
   "fließend", "gute Deutschkenntnisse", "native", "fluent") into a level and a
   confidence; only a clear requirement (confidence 0.7 or more) filters, and German
   named as a wish never does. Weekly hours are not filtered. Logistics come from the
   profile at `AUTOPILOT_PROFILE` (default `profile/personal_profile.yml` in the user data directory).
4. **Scores the rest** from 0 to 1: must-have coverage (50%: the known terms in the
   posting's requirements that the profile's skills cover), role type (25%: Werkstudent
   = internship > full-time starting after enrolment > other full-time), freshness
   (15%) and angle match (10%). `get_status` shows each job's score and breakdown.

Content hashes mark each posting new, changed or unchanged against the previous read,
and first-seen and last-seen dates persist across runs. A changed posting is
evaluated again; a posting gone from a board that was read completely is marked
removed and its job skipped.

### Company registry

The registry holds companies with their application system and board, each with the
lists that name it:

- `work-in-germany` and `ats-scrapers`: the seed lists, vendored under
  [`registry/seeds/`](../registry/seeds/README.md) with their provenance and licences
  (about 69,000 boards). `import_registry` reads them; a board a list no longer names
  loses that source, and one left with no source is removed.
- `manual`: the companies the user adds by hand in [`companies.yml`](../companies.yml)
  (`AUTOPILOT_COMPANIES`), for example regional Mittelstand the seed lists miss. The
  file is read again on every default `run_discovery`.
- `discovered`: boards named by the apply URLs of the postings discovery reads, such
  as a Bundesagentur posting that links to the employer's Personio page. Greenhouse,
  Lever (both regions), Ashby, SmartRecruiters, Workday, Personio, Recruitee, Join,
  Workable, softgarden and d.vinci URLs are recognised; a posting's link to its own
  board adds nothing. Job-board postings will add boards the same way.

A default `run_discovery` reads the company boards of the search settings, then the registry's `manual`
and `discovered` boards that are not pruned. Boards only the seed lists name are
candidates: they are validated and kept, but not read each night, since they are far
too many.

Each read of a registry board, by `validate_registry` or by discovery, updates its
status: `live` when it answers, `dead` when it is not found (404, or softgarden's
400 for an unknown account), and `pruned` once it was not found on `prune_after`
(`search.registry.prune_after`, default 3) separate days in a row. Several misses on one
day count once. A pruned board is kept, is no longer read or validated unless asked
for, and is live again when a read answers. A failed read of another kind (bot wall,
timeout) leaves the status as it was. `validate_registry` reads never-read boards
first, then the longest unread, `validate_limit` per call (default 50), and reads
SmartRecruiters and Workday boards one listing page deep without details. A d.vinci
account that does not exist has no host, so its failed read is not counted as a 404.

### Scheduled collection

The [Collect workflow](../.github/workflows/collect.yml) reads the public sources four
times a day (02:43, 08:43, 14:43 and 17:43 UTC; GitHub starts scheduled runs late or
drops them, so the night run does not rely on these) and on dispatch in GitHub Actions:
the search settings' boards, the companies added by hand, the boards earlier collections
discovered from apply URLs, and the Bundesagentur searches. It skips Workday
(`--skip workday`): every Workday host answers GitHub's runners with a Cloudflare bot
wall, so those boards are listed as skipped and read on the Mac instead. It uses no secrets, no logins, no job boards and none of
The user's files, and does no filtering or scoring. It writes the normalised postings,
each with first seen and last seen, as one gzip-compressed JSON set, kept as the
workflow artefact `collected-set` for 3 days and never committed. Each collection
starts from the previous set: postings keep their first-seen time, SmartRecruiters and
Workday details are reused, and discovered boards are read until one is not found.

Before the upload a leak check (`npm run collect -- check`) fails the job when the set
holds a field outside its schema, a secret (tokens, keys) or one of the user's personal
terms. Those are recognised by keyed hash: `collection-guard.json` lists HMAC-SHA256
values of their email, phone, full name, street and profile handles, never the terms
themselves, and without the key they cannot be checked against guesses. The key lives in
the login Keychain and in the Actions secret `COLLECTION_GUARD_KEY`, which only the leak
check step receives; without it the check fails and nothing is uploaded. Create the key,
set the secret and build the guard (again after changing any of those terms; `--replace`
makes a new key):

```bash
bash scripts/keychain-setup.sh guard
```

Before the nightly run, `scripts/fetch-collection.sh` waits for a collection still
queued or running; when there is none and the newest set is `FETCH_MAX_AGE_HOURS`
(default 3) or more hours old, it starts one (`gh workflow run`, which takes about 5
minutes; `FETCH_DISPATCH=0` turns this off) and waits for that, up to
`FETCH_WAIT_MINUTES` (default 30) in all. Then it downloads the newest set to
`runs/collected/collected.json.gz` with the user's own `gh` login on the host, so no GitHub
token reaches the processes the agents use. The launcher then reads on the Mac every source the set
did not read completely, the skipped Workday boards first among them
(`npm run collect -- complete FILE --previous FILE`); the set keeps its collection time.
A default `run_discovery` stores each source the set read
completely from it (origin `collected`, with the collection's first-seen and last-seen
times) and reads the rest now (origin `local`): sources the set lacks, skipped or failed
to read.
When the set is missing, unreadable or more than 12 hours old, every source is read now;
`collection` in the result says which. `run_discovery` with given sources always reads
them now. `AUTOPILOT_COLLECTED` sets the set's path.

Other settings: `AUTOPILOT_GREENHOUSE_API`, `AUTOPILOT_LEVER_API` (both regions),
`AUTOPILOT_ASHBY_API`, `AUTOPILOT_SMARTRECRUITERS_API`, `AUTOPILOT_WORKDAY_API` (in
place of each tenant's own origin), `AUTOPILOT_JOIN_API`, `AUTOPILOT_WORKABLE_API` and
`AUTOPILOT_PERSONIO_API`, `AUTOPILOT_RECRUITEE_API`, `AUTOPILOT_SOFTGARDEN_API`,
`AUTOPILOT_DVINCI_API` (each a template whose `{board}` is the account name, as in
`https://{board}.recruitee.com`) and `AUTOPILOT_BUNDESAGENTUR_API` (the Jobsuche
service base) override the source API base URLs, `AUTOPILOT_REGISTRY_SEEDS` (default
`registry/seeds`) sets the seed folder, and
`AUTOPILOT_NOW` fixes the clock to an ISO timestamp (tests use them).

Requires Node 26 (LTS) or later; `nvm use` picks the version from `.nvmrc`. TypeScript
runs directly through Node's type stripping, with no build step.

```bash
nvm use
npm install
npm run pipeline      # MCP server on stdio (AUTOPILOT_PIPELINE_LISTEN: Streamable HTTP, below)
npm run collect -- collect --out out/collected.json.gz   # one collection, as the workflow runs it
npm run typecheck     # tsc --noEmit
npm test              # node --test, driving the server as an MCP client
```

### Tailoring

Each selected job is drafted by one agent through the CV commands in `src/cv`, run as
their own process: `node src/cv/main.ts {command} applications/{folder}` in the user data
directory (each command may run for `AUTOPILOT_CV_TIMEOUT_MS`, default 300000;
`AUTOPILOT_CV_SCRIPT` names another script with the same interface). Several agents can work at once, each
through its own server process on the same state database: `next_job` claims a job
inside one database transaction, so no job is handed out twice, and every later tool
call names the agent and is refused for a job another agent holds.

The application folder is `applications/{Company}_{Role}`: the company without its
legal form and the title without gender markers, in PascalCase, under 40 characters,
with `_2`, `_3` when the name is taken. `record_job_posting` writes `job_posting.md` in
the apply skill's format from the agent's reading of the posting and answers the intake
questions without the user: `cv_lang` follows `posting_language`, `cover_letter` is true
unless the agent says the form takes no letter, `send_date` is the run's night (the
German calendar day the run started, the day before when it started between midnight
and 07:00), `start_date` follows the profile's earliest-start rule from that date, and
`contact` is the person the posting names or null for a generic greeting.

`run_cv` returns the exit code, stdout and stderr, every file in the folder with whether
the run wrote it, and `check-truth --json`'s report; a failing script is a result, not a
tool error. `record_fit` needs a passing `fit` run and a judgement for every "needs
judgement" row; it writes the agent sections of `fit.md`, which `fit` keeps on a rerun.
`finish_draft` accepts `drafted` only when the latest run of every command passed, with
`check-truth` and `build` after the last `select` and `ats-check` after the last `build`.

`propose_provisional` appends an item to `library/provisional.yml` with the job's
folder as `for_app` and classes it. It is critical, and the job is held for the user, when
it has a number or a profile skill no approved library item has, makes a company claim
(a `letter-company` or `letter-custom` line, or the company's name), is a letter
opening, carries German text, or the agent marks it critical. Item ids must be new to
the library.

### Overnight gate

`gate_jobs` decides, for every drafted job of the run, whether it may be submitted
unattended. A job is `released` for the applying phase only when its fit verdict is
`apply` with no must-have left `missing` (a `partially` row does not hold it), its
latest `check-truth` and `ats-check` passed, and no critical provisional item was
proposed for it or used in its CV. Every other job is `queued` for the user with all the
reasons it failed, which `get_status` shows. Whether every screening question has an
approved answer is checked later, while applying.

A queued job is written to the tracker (`otium.db` in the user data directory)
by the tracker module in `src/tracker/tracker.ts`: a row with status `Queued`, the verdict,
channel `autopilot` and the reasons as a note. A dry run queues the job but leaves the tracker alone, so a
test night does not mark postings as already handled. If the write fails, the job stays
`drafted` with the error and the next `gate_jobs` call tries again. Each job is decided
in its own transaction, so several server processes never gate a job twice.

Skipping a queued job in the morning review sets its tracker row to `Skipped` the same way, so the review UI writes only the tracker (`otium.db`). The row is written before the decision, so if the write fails the review answers 502 with the error, the job stays undecided and Skip can be retried. A dry-run job has no row and is not written.

### Document staging

`stage_documents` prepares a released job's uploads (also while it is `applying` or
`needs-you`, for a refill). `documents.yml` (`AUTOPILOT_DOCUMENTS_CONFIG`)
lists each document with its file, its upload name, and when it goes: the CV and cover
letter come from the job's application folder (the letter only when the job takes one),
the rest are curated copies in `documents/` (`AUTOPILOT_DOCUMENTS`):
the transcript, the enrollment certificate for Werkstudent and internship roles, the
dean's list certificate and the TechStaunch experience letter. The Oracle and Anthropic
certificates are not listed, since they are on the CV. Each curated document is one
file (bilingual or English only), sent whatever the posting's language; the upload names
follow the job's CV language, which follows the posting. (`documents.yml` also takes a
file per language, `{ en: …, de: … }`; when the job's language has none, the first one
listed is used.)

The documents are copied under their upload names into `{AUTOPILOT_STAGING}/{job id}/`
(default `runs/staging`), with `staging.json` recording what was staged. A path that leaves
the documents folder or the application folder, through `..`, an absolute path or a link,
is refused, as is a CV or cover letter that is missing or not a readable PDF (built for
the job, so the job fails at staging). An owner-encrypted PDF (it opens without a
password but restricts editing, as an enrollment certificate may) is decrypted for the
merge and copied as it is (#83); one that needs a password, or keeps its objects in
compressed object streams, cannot be merged. A curated document that is missing or
cannot be read is not a failure: it is left out of the uploads and the merged PDF, and recorded as a
warning (`staging.warnings`, `documentWarnings` in `get_application`, and the tracker
note), so the job goes on with what exists. If the portal then shows an upload slot or
question that needs a skipped document, the agent flags the job `unknown-page`
(needs-you) naming the document. Every document is checked before anything is written,
and staging again replaces the job's folder. Every staged document is also merged into one Anlagen PDF in `anlagen.order`, for
portals with a single upload slot; the order must list every document, so none is dropped.
For portals with a text field instead of an upload, the result carries the letter as text
(salutation, paragraphs, closing and signature), read from the `cover-letter.html` the
build rendered, so it is the same approved text as the PDF.

### Answers and provenance

`lookup_answer` answers a screening question only from `answers.yml`
(`AUTOPILOT_ANSWERS`), the user's approved answers, each entry with the question variants
it covers. A question equal to a variant is an exact match (confidence 1); one equal
once case, accents and umlauts, ß, punctuation, spacing and `*` / `(optional)` markers
are ignored is a normalised match (0.9), spaces and hyphens inside words included.
Anything else is `unknown` to the bank: `resolve_questions` lists it in `write` with the
bank, and the agent writes the answer from the user's facts (an entry asking the same in
other words, a personal field, the staged letter), recorded with source `written` and
what it rests on; it flags the job only when a required question needs a fact it was not
given. The user's bank answers are used for every question they cover,
diversity and disability questions included, whether the form requires them or not
(the shipped file holds their gender, disability and ethnicity answers). Only an optional
diversity or disability question the bank does not cover (veteran status, sexual
orientation, …) falls back to "Prefer not to say" by rule; a required one stays
`unknown`. The file is read on every call, and two entries sharing a variant are refused.

`get_personal_field` reads street, postal code, city, country, nationality,
salutation (per form language), salary expectation (per role type: werkstudent,
internship, full-time) and date of birth from `application_details` in the profile.
An empty field is `unknown`; the date of birth is `withheld` unless the form requires it.

`record_form_value` records each value the browser agent writes into a form, for a job
in `applying`, with its source: `answers`, `profile` and `rule` values are resolved
again by the pipeline, which records the entry or profile field, the match and the
confidence, refuses an unknown one, and notes whether the written value equals what the
source says (`matchesResolved`: a mismatch is recorded, not refused, so a translated or
reworded option stays visible for the morning review);
`story` and `document` values carry the agent's reference and confidence.
`get_form_values` reads them back for a job.

### Applying

The browser agent applies to released jobs one at a time, in phase `applying`.
`next_application` hands it the best released job (or, after a restart, the one it
already holds, `resumed`); while another agent applies, it gets `wait` instead. Right
before a job is handed out, its posting is checked to still be open with one plain
request: a status the runbook lists as closed (404, 410) or a redirect to the system's
closed-posting page (Greenhouse's `?error=true`) skips the job, and the next one is tried;
an inconclusive check (a bot wall, a timeout) is reported with the job and the browser
sees the page itself. The job comes with its staged documents (as `stage_documents`
returns them), the personal fields resolved from the profile for its role type and
language, and its system's runbook.

Runbooks live in [`runbooks/`](../runbooks/) (`AUTOPILOT_RUNBOOKS`), one `{system}.yml` per
application system: Greenhouse, Lever, Ashby, Personio, Recruitee, SmartRecruiters,
Workday, SuccessFactors and JOIN, plus `board-form` for a job board's own form (#68)
and `linkedin-easy-apply` for LinkedIn's Easy Apply modal (#71), which name no host.
Each names the hosts it covers (`*.myworkdayjobs.com` covers every subdomain), the
closed-posting rules, the success rule (a URL pattern, one or
more page-state attributes, or `page_text`), the step cap, the upload
order, the Submit-button rules (ignore hidden duplicates), the demographic questions and
the CAPTCHA or bot-wall points. A page-state rule matches an attribute's whole value or
one of its space-separated tokens, so a class such as Ashby's
`ashby-application-form-success-container` works. `page_text: true` lets the page's
wording count, for systems whose real confirmation keeps the apply URL and carries no
marker (Personio, Recruitee, SmartRecruiters, SuccessFactors, JOIN and the generic
runbook): an English or German confirmation ("Vielen Dank für Ihre Bewerbung", "Your
application has been received") on a page with no file upload, no send button and no
"almost complete" or "not yet submitted". Such a submission is recorded `by: page-text`
and its tracker note says the employer's mail is not in yet; the mail, when it comes,
is matched as the confirmation. Greenhouse, Lever, Workday, Ashby and the board runbooks
never count wording, since their decoys (a hidden Submit's thank-you page, a review page
that thanks before Submit) read the same. A job gets the runbook named after its
source, else the one whose hosts cover its apply URL (a Bundesagentur posting that
applies on SuccessFactors gets that runbook); a job with neither is flagged for the user,
except a job-board posting, which gets the runbook of the page its apply button leads to
(`classify_landing`, see Job-board discovery).

A page or system no runbook covers is applied to with the generic runbook
(`runbooks/generic.yml`, #107) instead of going straight to the user: `classify_landing`
chooses it when the page the apply button opens has an application form, and
`next_application` when a job's system has none. It is careful: a bot check, a login, a
required question nothing answers or a page with no form flags the job, and success counts only on a whole
confirmation path segment (`/danke`, `/thank-you`, `/bestaetigung`, ...), a query flag
(`?submitted=true`) or confirmation wording once the form is gone (`page_text`);
otherwise the agent flags "looks submitted" after its one Submit click and the user
confirms it. A CAPTCHA is never solved, by any runbook.

Each runbook's header says what it was checked against. Greenhouse, Workday and Personio
are checked against the mock application site's flows (`test/runbooks.test.ts` takes a
Workday job through the pipeline tools: the review page is refused, the page after its
Submit is recorded, and the endless questions step hits the step cap); every runbook is
checked to refuse the mock site's Workday review page and hidden-Submit page. No runbook
has been checked against a live submission yet. Where a system's real confirmation page
is not known, the runbook has only the mock site's page-state rule, so a real submission
there is refused as proof and the agent flags the job (`unknown-page`, "looks
submitted") without clicking again; the user confirms it in the morning.

`AUTOPILOT_{SYSTEM}_BOARDS` (`AUTOPILOT_GREENHOUSE_BOARDS`, `AUTOPILOT_WORKDAY_BOARDS`,
...) puts another origin in place of that runbook's hosts in apply URLs, so tests and the
acceptance run reach the mock application site.

While filling the form the agent calls `record_step` for every page (past the step cap
the job is flagged, `stop` true), `resolve_questions` with every screening question
before filling any (any question without an approved answer flags the job with those
questions; an uncovered optional diversity question is answered by rule), and
`record_form_value` for every value. `ready_to_submit` clears it to click the real
Submit button once: the time is stored before the click, a job is never cleared twice,
and a job handed out again after a crash carries `submitClickedAt`, so the agent checks
the page instead of submitting again. In a dry run `ready_to_submit` ends the job as
`skipped` and Submit is never clicked. `record_submission` takes only the job id: the
pipeline reads the URL and HTML of the page open in the agent's browser and takes a
full-page PNG itself, through the agent's own session in the browser proxy (the page must
be on the job's apply host or a runbook host, and the stored HTML has vault passwords
replaced by `<secret>`). Only the runbook's success rule makes it a submission. The
screenshot and confirmation page are saved under `{AUTOPILOT_PROOF}/{run}/{job}/` (default
`runs/proof`), the job is `submitted`, and the tracker row becomes `Submitted` (channel
`autopilot`) through the tracker script; a tracker failure is reported and the job stays
submitted. `flag_job` hands a job to the user (`captcha`, `login`, `unknown-question`,
`unknown-page`, `step-cap`, `error`): it becomes `needs-you` with the reason, the saved
progress (URL, pages, recorded form values, whether Submit was clicked, the screenshot)
and a `NeedsYou` tracker row; a dry run leaves the tracker alone. `get_application` reads
a job's application back.

### Needs-you handoff and the review UI

A flagged job waits in the review UI's needs-you queue (`npm run review`, or the
`scripts/otium.sh up`, on `http://127.0.0.1:6090`) with its reason, the screenshot and the
page it stopped on. **Resolve** takes the job's browser tab over: when the tab is still
open (the agent opens every job in a new tab and leaves a flagged one open) it is brought
to the front in the Chrome window with a "your turn" banner; when it is gone the job is released with
a refill request, `next_application` hands it out first with `handoff.mode` `refill`, and
the agent fills the recorded form values up to the blocking page and calls `hand_over`,
which puts the job back in needs-you with the banner up and the tab held for the user. While
The user holds a tab, the browser proxy answers every agent browser call with a refusal and
`next_application` waits (`wait.reason` `held`). A hold blocks the browser for an hour at
most: after that it lapses (The user walked away), the agents go on with the other jobs, and
the job stays in needs-you with its tab open for Resolve to take over again. A refill
asked for more than an hour before `hand_over` holds nothing: nobody is waiting for it,
so the refilled tab waits with the banner while the night goes on. A job that was
blocked on a company portal's sign-in, with no account made there yet, is never refilled
for the user: Resolve (tab gone) and Done both give it to the agent, which signs in itself
(on that page when its URL names the job, else from the job's own apply URL). **Done** takes the banner down, hands the tab back and
releases the job with `handoff.mode` `continue` and the page the user left it on; the agent
takes it first and finishes from that page. The banner in the tab has its own
**Continue** button, so the user can hand the job back without leaving the tab: the review UI
checks the held tab every 2 seconds (`AUTOPILOT_BANNER_POLL_MS`), puts the banner back
after a navigation and treats a Continue click as Done. A note for the agent (at most 500
characters) is given with Done on the job card and reaches the agent as `handoff.note`.
The banner takes no note: a page script can write to the page, so text read from it never
reaches the agent as the user's words; the worst a forged click does is hand the job back early.
Resolve and Done also work for a job of a run that has finished (#102): the job is handed
back and waits for the next live run, or for **Apply now**. **Stop** (or `scripts/otium.sh stop`,
which runs `src/review/stop.ts`) stops the run: every run tool and
every agent browser call is refused until `resume_run`.

When a job needs the user, the pipeline server posts a message with the reason, where the
browser is and the review link. It also announces jobs the gate queued for approval and the
end of every run, with its counts. Silent mode (below) holds all of these back. Where the message goes, first match wins:
`AUTOPILOT_CHAT_COMMAND`, a shell command that gets the message on its stdin;
`AUTOPILOT_CHAT_TARGET`, a `hermes send` target; `AUTOPILOT_NOTIFY=mac`, a macOS
notification through `terminal-notifier` (arguments only, never a shell string; osascript
when it is missing), which the launcher sets; else the server's log. Clicking a
notification opens the review UI on that job (`#job=<id>`).

**Silent mode** is for running Otium while the user sleeps or is out. While it is on, none of the
messages above is sent, whatever the channel: they are written to `quiet-held.jsonl` next to the
state database (`AUTOPILOT_QUIET_HELD`), and when silence ends the pipeline server tells them in one
message (at most ten listed) within a minute (`AUTOPILOT_QUIET_FLUSH_MS`, default 30000). Runs, the
review UI's queue and the browser tab's banner are unchanged, so nothing is lost: silence hides
only the ping. Two settings, read on every notice (no restart): `pipeline.notifications.silent` (true: silent until set back) and `pipeline.notifications.quiet_hours` (`enabled`, `start`, `end`: silent every day between these times, in `pipeline.timezone`; may pass midnight).

Set them in Settings, Notifications, with `otium quiet on|off`, `otium quiet hours 23:00 08:00` and
`otium quiet hours off`, or from the menu bar item (Go silent). A notification setting the pipeline cannot read never
silences a notice.

**Apply now** (#102), at the top of the review UI, applies the jobs the user approved or
handed back without waiting for the night: with no run open it starts Hermes detached
(`hermes -p otium chat -Q -s otium-run`, pid and log in
`runs/services/hermes.*` like `scripts/otium.sh run`), which calls `start_run` with
`apply_only` true. An apply-only run is live, starts in phase applying and has no
discovery rounds; `next_application` hands out only those jobs. With the run stopped the
button resumes it instead; while a run is running it takes the jobs at its next
application anyway, so the button is off, as it is while the user holds a tab or Hermes is
already working.

A resolved job is always finished (#104): whenever the user hands a job back (Done or
Continue) and no agent will take it, the review UI starts Hermes by itself, as Apply now
would (`AUTOPILOT_AUTO_APPLY=1`, set by the launcher; checked every 15 seconds). That is
when the run is over (finished, or reporting: the job is carried over and an apply-only
run starts once the run has ended), stopped (it is resumed), or running in phase applying
with nothing moving for 10 minutes (`AUTOPILOT_IDLE_MINUTES`; Hermes is asked to carry
on with it). Each hand-back starts Hermes once at most, so a Hermes that fails is not
started over and over. A dry run's job is never carried into a live run, except one the user
hands back after that dry run is over: handing it back is their go to apply to it for real,
so it goes out with the next live run (or Apply now) like a live run's. A tab showing a
handed-back job no agent has finished yet stays open when a run ends, so the next run
carries on in it. `GET /api/status` gives the live status the UI shows: the run, its
counts, each job being applied to with its last page and step, and the Apply now state.

The review UI is a small JSON API (`src/review/server.ts`) and a React app built with
shadcn/ui and Tailwind in [`web/`](../web/) (`npm run build:web` builds it into `web/dist`).
It listens on loopback, answers only to the host names
it is reached by, takes actions only as same-origin JSON requests and never reads the
vault.

### Morning review

The review UI's other views are the morning review (issue #25):

- **Run summary.** Every run writes `AUTOPILOT_SUMMARY_DIR/{run id}.md` and `.json`
  (default `runs/summaries`) whenever it ends: finished, or stopped by `stop_run`, the
  Stop button or `autopilot stop`. It lists the submitted
  jobs with their proof, the queued jobs and flagged jobs with the reasons, errors, form
  values that differ from their source, and the minutes and the model tokens used (the model
  proxy counts the `usage` each answer reports). `get_run_summary` gives the agent the
  same text at any hour, to explain the night.
- **Documents** (#106). Each drafted job of a run, its state and score, with buttons that
  open its CV and cover-letter PDFs (every PDF in its application folder) in a new tab.
  Read only: a serious problem is fixed in the user data directory afterwards. A file is
  served only when it is a PDF directly in the folder the job's draft names, inside
  `applications/` of the user data directory (real paths, so a link cannot lead out).
- **Provisional text.** Each item of `library/provisional.yml` with the reasons it was
  held. Approve (as it is or edited) moves it into the approved library
  (`src/cv/provisional.ts`, which puts everything back if a write fails); Reject drops it.
- **Queued jobs.** Approve or Skip each job the gate queued. An approved job goes out in
  the next live (not dry) run, or the apply-only run Apply now starts: `next_application`
  releases it into that run as soon as it is asked, with its draft. A dry run never takes it. A LinkedIn-only job is approved
  like any other and applied to through Easy Apply (#71).
- **Answers.** The screening questions flagged jobs asked that `answers.yml` does not
  answer. An answer is saved into `answers.yml` (as a new entry, or as another wording of
  an entry) and the next lookup uses it; the file is checked to load before it is written.
- **Vault.** The review server has no vault key: the view shows
  `scripts/otium.sh vault`, which decrypts the vault on the Mac with the Keychain key
  and prints it in the terminal.
- **Tracker history.** The tracker's rows (read only), the employer replies with interview
  invites called out, and the provisional decisions.

The review UI reads the state database and the user data directory, and writes its
`library/`, tracker and `answers.yml`; Hermes reads none of them (#52).

### Accounts and verification mail

Sites such as Workday and SuccessFactors need a candidate account per company site. The
agent creates it itself with the dedicated Mailflare address, never with the user's own:
`pipeline.accounts.address` (default: none), and
`accounts.reserve` for a site that blocks the first address (null until the user creates
that mailbox and allows it for the Mailflare key). The CV, the letters and the email
field of application forms keep the profile's own address; the account tools never
touch them. When the user allows their own address for the Mailflare key too,
`classify_replies` and `record_submission` (which takes an employer's confirmation mail
as proof when a portal lands on no confirmation page) read it as well, under the same
rules: only mail from the application's system or the company's domain, after the
submission; until then it is listed as unreadable.

| Tool | What it does |
| --- | --- |
| `get_account` | The account for the site open in the browser: the email to sign up or sign in with, whether it exists yet |
| `fill_password` | Type the site's password into the focused password field; on first use make a new unique password and store it with the email. Never returns it |
| `use_reserve_address` | Move a site that refused the address to the reserve address with a new password; once |
| `get_verification` | The links (to the job's own site only) and codes in mail from the system's sender to the account address since a time at most 30 minutes back; nothing else of the mail |
| `classify_replies` | Read employer replies in the dedicated mailbox, classify them, set Rejected or Interviewing in the tracker, match confirmations (see Replies) |
| `get_replies` | The replies read so far, with the interview invites and the replies that need the user |

The site is always the host of the page open in the agent's browser, and it must belong
to the job the agent holds (the apply URL's host or one of its runbook's hosts), so a
page elsewhere can never have a password typed into it. `fill_password` also refuses
unless the focused element is a password field, and checks afterwards that all 24
characters landed in it.

**The vault** (`AUTOPILOT_VAULT`, `/data/vault/vault.age` in the stack) is an
age-encrypted YAML file with one entry per site: login email, password and created date.
It is encrypted to the age identity in `AUTOPILOT_VAULT_KEY` (from the Keychain), so
The user can read it with `age -d -i <key file> vault.age`. A site's first sign-up takes
The user's fixed password when they set one (`scripts/otium.sh vault set-default`), else
16 random characters with an upper- and lower-case letter, a digit and a symbol, unique
per site; either way the site keeps it in its own entry, so a new fixed password applies
to new sites only. `scripts/otium.sh vault set <site>` stores their own password for
one site (an account they made or reset by hand), and `vault list` names the sites without
any password. The pipeline reads the vault on every call, so these take effect at once.
One fixed password everywhere is the user's choice (2026-11-23): one leaked portal exposes
the others, which share the Mailflare address.
An entry counts as confirmed only once the site took its password: the agent reports
every sign-up and sign-in with `account_outcome`, and `vault set` counts as confirmed. A
rejected sign-in on an unconfirmed entry (a registration that never went through, as on
Siemens and Mercedes on 2026-11-23) drops the entry so the agent registers again; on a
confirmed one the agent resets the password through the site's forgot-password mail
(`fill_password` with `new_password`), and flags the job only when that fails too.
`fill_password` empties the field before typing and types for one call at a time.
The server removes the vault key and the mail password or key from its environment once read, and no
tool result or log line holds a password.

**The browser proxy.** Playwright's page snapshots show the value of every text field,
password fields included, so the agent would read a password in its first snapshot
after `fill_password`. The agent harness therefore reaches Playwright MCP only through
the pipeline server's browser proxy (`AUTOPILOT_BROWSER_PROXY`, default `127.0.0.1:8932`,
in front of `AUTOPILOT_BROWSER_UPSTREAM`, `http://127.0.0.1:8931`). It passes every request
through and replaces each vault password with `<secret>` in every answer, event streams
included. It also remembers the browser session the agent works in, and `fill_password`
presses the keys in that session, so they go to the agent's own tab and the answers come
to the server only. Not covered: a password a page prints to the console as an error
(Playwright logs those to `runs/browser-output`).

- **No snapshot files.** Playwright MCP would write a snapshot file, passwords in plain
  text, after every action, and answer with a link the agent cannot open. The launcher
  starts it with `--snapshot-mode none`; the proxy takes the snapshots, which then come
  back inline. The `filename` arguments are refused, so the agent writes no file either
  (one in the staging folder could be uploaded).
- **The page after every action.** An action is answered with the page it led to: a new
  page in full, otherwise what changed, with the problems the page shows first
  (`src/accounts/page-view.ts`). Long pages are cut below the 100,000 characters Hermes
  passes on whole, controls kept.
- **Checked on the live page.** Before an acting call the proxy reads the page again, so
  the guards judge the URL and element labels of that moment, parsed as YAML so page text
  cannot pose as a ref or URL. The agent's calls run one at a time.
- **Human checks.** A CAPTCHA or "are you human" check is never clicked, typed into or
  photographed (`src/accounts/human-check.ts`); the agent is told to hand the job over.
  It is found by its words, and before a screenshot also in the DOM; a check that shows
  neither is not recognised.
- **Vision.** `browser_take_screenshot` gives the agent a picture, except while the page
  holds a vault password or a human check. The endpoint shows a model no image inside a tool
  message (it describes one it has not seen), so the model proxy moves the last three into
  user messages (`src/model-proxy/images.ts`); with no model that can see, the call goes on
  without them.
- **Tabs.** `browser_close` is not the agent's (it closes every tab, those left for the user
  included), nor are tabs in an isolated context.

**Verification mail** is read from the account mailbox (`src/accounts/mail.ts`,
[`docs/setup/mail.md`](setup/mail.md)): over IMAP (`AUTOPILOT_IMAP_HOST`,
`AUTOPILOT_IMAP_USER`, the password from the Keychain; the mailbox opened read-only, the
server asked only for mail to the account address, such as a plus address
`you+jobs@gmail.com`), or through Mailflare's MCP server (`MAILFLARE_MCP_URL`,
`MAILFLARE_MCP_KEY`, with a key limited to the dedicated mailbox and to reading). Only
the metadata of recent mail is listed (inbox and spam); a body is opened only for mail
to the site's account address, inside the window, from a sender in the runbook's
`mail_from` (addresses or `@domain`, subdomains included; `AUTOPILOT_{SYSTEM}_MAIL_FROM`
replaces it, for the mock site). Workday's and SuccessFactors' senders are not yet
checked against live mail.

`test/accounts.test.ts` takes a Workday job of the mock application site through these
tools with a fake Playwright MCP behind the proxy and a fake Mailflare server over the
mock site's mailbox: the account is created and verified with what the tools typed and
returned, mail from other senders, to other addresses or before the window is never
opened, and no password appears in any tool result, browser answer or server log.

### Replies

`classify_replies()` reads the dedicated mailbox (the account address, and the reserve
address when it is set and Mailflare allows it) for replies to submitted applications of
any run in the last 30 days, and classifies each one:

| Class | Read from | Tracker |
| --- | --- | --- |
| `rejection` | "unfortunately we", "not moving forward", "other candidates", "leider müssen wir", "Absage", "andere Bewerber" and similar | `Rejected` |
| `interview-invite` | "invite you to an interview", "schedule a call", "book a slot", "Einladung zum Gespräch", "Vorstellungsgespräch" and similar; a sentence with "if", "should", "falls", "wenn" is a promise, not an invite | `Interviewing` |
| `confirmation` | "we received your application", "thank you for applying", "Eingang Ihrer Bewerbung" and similar | unchanged (`Submitted`) |
| `other` | everything else, and a mail that reads as a rejection and an invite at once (then `needsReview`) | unchanged |

The rules are plain patterns over subject and text in English and German (no model),
since a class decides a tracker status. The status is set only through the tracker
module (`src/tracker/tracker.ts`); an older reply that arrives late
never undoes the status a newer rejection or invite set, and a write that failed is
recorded on the reply and tried again by the next call, without opening the mail again.

A reply is matched to the application it answers: the application was submitted before
the mail, and the mail comes from a domain carrying the company's name (a recruiter
writing from `@acme.com`), or from the application system's sender (`mail_from` in the
runbook, or `AUTOPILOT_{SYSTEM}_MAIL_FROM`) and names the company. Two applications at
one company are told apart by the role's title in the mail; when that does not settle it,
the mail matches none and is flagged `needsReview`, and nothing is written. A confirmation
matched to its application deletes that application's saved confirmation screenshot (the
confirmation page stays); a confirmation matching none leaves every screenshot alone.

Privacy stays as for verification mail: a body is opened only for mail to the account
address, inside the window since the earliest submission, from a sender that can be an
employer of a submitted application, and never twice (the Mailflare mail id is
recorded). Neither tool returns a mail's text or subject; the store keeps class, sender
address, times, the application and the tracker result only.

`get_replies` lists what was read, newest first, with `interviewInvites` (never to be
missed) and `needsReview`; it is the view the review UI shows. Both tools work at any
hour and without an open run: replies arrive days after a run, and reading the mailbox
touches neither a job board nor the browser.

### Retention

Personal data must not pile up (spec story 79). `run_retention()` deletes what is due
and lists it (`deleted`, with a `kind` for each: `step-artefact`, `staging`,
`agent-log`, `failed-draft`, `unselected-job`). The server runs the same sweep when a
run starts, and `record_submission` deletes the finished application's own artefacts
right away, so nothing depends on an agent calling the tool.

- **When an application finishes** (submitted, or skipped after the open check or in a
  dry run): its step screenshots (everything in `{AUTOPILOT_PROOF}/{run}/{job}/` but
  the two files below) and its staged uploads in `{AUTOPILOT_STAGING}/{job}/`.
- **After 15 days at the latest**: any step screenshot or flag screenshot in the proof
  folder, any staged upload folder, any file in `{AUTOPILOT_LOGS}` (default
  `runs/logs`, where the agent harness writes its logs and step screenshots), the
  application folder of a job whose draft failed (never started applying, never
  sent), and the scraped postings of jobs that were never selected (no draft, no
  application) that no run touched and no board listed for 15 days. A flag screenshot
  of a job still waiting for the user is kept until then.
- **Never deleted**: the sent CV and cover letter (the job's application folder in the
  user data directory), the confirmation page (`confirmation.html`), and the
  confirmation screenshot (`final.png`) until its confirmation mail is matched;
  `classify_replies` deletes that one then (see Replies), retention never does.

Age is the file's modification time (a posting's last sighting, a job's last state
change) against the server clock. Deletion is confined to the proof, staging, agent log
and `applications` folders: every path is resolved first and refused outside its
folder, and a link is removed itself, never followed. `run_retention` touches no job board and no browser, and
the user may call it at any time.

### Caps and pacing

These are the `pipeline.*` settings (Settings, A run and Caps and pacing), read on every call; a setting you never set takes the spec's value.

**A run starts at any hour.** Nothing in the pipeline depends on the time of day: no tool is refused
for the hour, and a run is never stopped by the clock. The boards' caps below protect them
instead, over any 24 hours. A `run_window` key in an older `pipeline.yml` is not imported. To start
runs by themselves at a time and on the days you choose, use the schedule (Tonight, or `otium schedule HH:MM dry|live [daily|weekdays|weekends|mon,wed,fri]`): a launchd job starts the stack when it is down and then the run, so it needs only the Mac awake; a run missed while it slept starts when it wakes.

**Caps over 24 hours.** Job-board work in the logged-in browser goes through `use_site`, called
before each job-page view (`view`) or application (`apply`) on a board. It counts the
action against the board's cap over the last 24 hours, and is refused once the cap is reached
(the answer says when it has room again):

| Site | Job-page views | Search-page views | Applications |
| --- | --- | --- | --- |
| `linkedin` | 40 | 16 | 5 (Easy Apply, #71) |
| `xing` | no cap | no cap | 5 |
| `stepstone` | no cap | no cap | 10 |
| `indeed` | no cap | no cap | 10 |

Search results pages have a budget of their own (`pipeline.caps.{site}.searches`),
so they cannot use up LinkedIn's job-page views. `use_site` takes `action` `search` for a
results page, `view` for a job page, or `apply`.

**Opening a page needs a permit.** `use_site` counts the page and gives one permit for one
page of that kind. The browser proxy takes it when the agent opens a board page by address
(`browser_navigate`, `browser_tabs new`) and refuses the page without one, so the caps and
the pacing hold whatever the agent forgets. A page reached by a click inside a page is not
counted. `AUTOPILOT_BOARD_PERMITS=off` turns the rule off (the tests do).

Each action counts for 24 hours from the moment it is counted, so a run that starts at 15:00 and
one at 23:00 share the same budget, and a run across midnight never gets a second one. Counts
are kept in the state database and hold across restarts and server processes. `get_site_limits`
gives each budget's `freeAt`: when a used-up cap has room again.

**Pacing.** Each counted action draws a random gap between `pacing.min_gap_seconds` (20)
and `pacing.max_gap_seconds` (60) and stores the board's next allowed time;
`use_site` is refused before it, with how long to wait. `AUTOPILOT_PACING_RANDOM` (0 to
1) fixes where the gap falls, for tests.

**Site stops.** `report_site_warning` (a warning, checkpoint, verification prompt or
login wall, kind `login`) stops that board for 24 hours; the first report is kept while the
stop holds. `get_site_limits` shows each board's counts, stop and next allowed time.

### Job-board discovery

LinkedIn, XING, StepStone and Indeed are read by the browser agent in the logged-in
Chrome, never by `run_discovery` or the scheduled collection. `search.job_boards.*` in
the settings names the boards and the searches; `get_board_searches` turns
them into each board's search pages (`AUTOPILOT_{SITE}_BOARDS` replaces a board's origin,
for the mock site) with the board's budget for the last 24 hours. The agent reads each board in
one tab of its own, calls `use_site` before every page it opens there (search and job
pages: on LinkedIn they count against its 40 views), and hands the job pages to
`record_board_postings`. Those postings go through the same merge, tracker check, hard
filters and scoring as any other source's; they never mark a posting removed, since a
search page shows only part of a board.

Where a board posting is applied to:

- **Company page** when it links to the company's own application page
  (`company_apply_url`). `next_application` hands it out with that page's runbook (a
  Greenhouse link gets Greenhouse's), and a company board the registry can read is added
  to it as discovered.
- **Where its apply button leads** for a LinkedIn, XING, StepStone or Indeed posting
  without one, and for a board posting whose company page has no runbook (issue #68). A
  LinkedIn-only posting is gated like any other job (#71): it is not queued for the user.
  The button may open the company's careers page, redirect to an ATS, open the board's
  own form or, on LinkedIn, Easy Apply, so
  `next_application` hands the job out with `landing.status` `pending` and no runbook. The
  agent opens the posting, follows the button and calls `classify_landing`, which reads
  the page in the agent's tab itself (URL and HTML, as `record_submission` does) and
  decides:
  - an ATS or company host with a runbook (by its hosts, or under its
    `AUTOPILOT_{SYSTEM}_BOARDS` origin): the job's system, apply URL and runbook switch to
    it. A closed-posting redirect skips the job, and so does a page another job of the
    run already stands for (one of its postings links there, or its own landing switched
    there), so a posting is applied to once. The proof and account checks (`belongs`)
    accept the new host only because of this switch.
  - the board's own form on XING, StepStone or Indeed: the generic
    [`board-form`](../runbooks/board-form.yml) runbook, which fills only what the personal
    fields, the answer bank, the staged documents and the answers written from them answer,
    and flags only a required question nothing answers. `ready_to_submit` counts the application against the board's nightly cap
    and its pacing before clearing Submit; an application on an ATS the board redirects
    to counts against nothing on the board. While the board is stopped `next_application`
    passes its postings over (`deferred`); at its cap it still hands out postings not
    yet followed (their button may lead to an ATS), and a posting whose button led to the
    board's form goes back to `released` and waits for the next night.
  - LinkedIn (#71): a posting that links to the company's website is refused with
    "follow that link", so the employer's own channel is used. One whose only way to apply
    is Easy Apply, read on its own `/jobs/view/{id}/` page before anything is clicked, gets
    the [`linkedin-easy-apply`](../runbooks/linkedin-easy-apply.yml) runbook on that posting:
    contact fields from the personal fields, the job's own staged CV uploaded (never a CV
    LinkedIn has stored) and the letter where the modal asks for one, every screening
    question through `resolve_questions` (an unknown one flags the job with its text), and
    the review step checked. `ready_to_submit` reads that review step itself and is refused
    unless it shows the staged CV's file name; then it counts the application against
    LinkedIn's cap (5 a night) and pacing (20 to 60 s), as for a board's own form. At the
    cap, and while LinkedIn is stopped, `next_application` passes LinkedIn postings over
    before they are opened (`deferred`), so they wait for the next night without spending
    one of LinkedIn's 40 views. A posting another job of the run already stands for is
    skipped.
  - an unusual-activity notice or security check on LinkedIn (kind `site-warning`):
    flagged `captcha`, and LinkedIn stops for the night. `flag_job` with kind `captcha` or
    `login` on any job board's page stops that board too, as `report_site_warning` would.
  - a job board's login page (by URL or a password field): flagged `login`, never logged
    into, and the board stops for the night, as `report_site_warning` would. That login is
    the user's own account.
  - a company portal's sign-in or account page (Taleo, Avature, a company's own candidate
    portal): applied to with the `generic` runbook. The agent registers or signs in with
    the dedicated address (`get_account`, `fill_password`), and `get_verification` reads
    the verification mail from the portal's own domain (`@example.com` for
    `jobs.example.com`). The sign-in is not handed to the user: `flag_job` refuses kind
    `login` on a portal until the account was made, so it is flagged `login` only when
    that account cannot get in, and `apply-by-hand` when the portal has no registration
    with email and password. Jobs that share a sign-in path are told apart by the posting
    number in the query; a sign-in page that names no job (Taleo's `flow.jsf`) never
    makes a job a duplicate of another.
  - anything else: flagged `unknown-page` with the URL.

  `classify_landing` takes only the job id, and `ready_to_submit`, `record_submission`
  and the account tools are refused until it has run. Following the button is capped:
  `record_step` counts each page on the way and `classify_landing` records the page it
  reads, and past 8 pages the job is flagged `step-cap` with the current URL; the
  runbook's own step cap then counts from the classified page. No open check is made for
  such a job: a request from the pipeline to a board could look like a bot, and the agent
  sees a closed posting on screen. Every board posting is classified: a runbook named
  after a board is never used for its pages.

**Browser rules.** The browser proxy (`AUTOPILOT_BROWSER_UPSTREAM`) enforces the board
rules on the agent's own Playwright calls (`src/boards/guard.ts`), judged on a snapshot
it takes just before each acting call: the page's URL, each element's own label and text,
and the dialog it sits in. It fails closed: on LinkedIn a selector, a ref the page does
not show or an element without a label is not clicked, and the agent's own description
can only get a call refused. In the Easy Apply modal only fields are typed into or
filled, and there is no double click, Enter or typed tab (each can press Submit).
LinkedIn is read only: no apply button is clicked except a link to the company's
website, nothing is typed, uploaded or filled, no connect, message, follow or profile
button is clicked, messaging, network and profile pages are not opened, no key but
scrolling and navigation keys is pressed, no script clicks or submits, and the apply flow
is not opened. The one exception (#71) is the job being applied to through Easy Apply,
while its landing is `linkedin-easy-apply`, and only on its own posting page: there the
Easy Apply button may be clicked (or its apply flow opened), elements inside the dialog
labelled "Apply to …" may be typed into, filled, selected and clicked, and only the job's
own staged files may be uploaded; the modal's Submit button only after `ready_to_submit`
cleared it. Other postings, the search box, messaging overlays and anything outside the
modal stay refused, and so does the job's own posting once it is no longer applied to. A
board stopped for the night is not opened or used again, and no board's login,
checkpoint or verification page is typed into.

### Pipelined run

Each job moves through its own states while the run is still discovering (issue #39),
so discovery, tailoring and applying overlap in one night:

- `start_discovery` reads the default sources in the background of the server process
  and returns at once; `get_discovery` shows its progress. Boards on different hosts are
  read at once through the same per-host limiter as before (no more requests per host),
  and each board is stored and scored as soon as its read finishes.
- **Running selection.** With `search.early_select_score`, a job scoring at
  least that is selected as soon as it is scored, never more than `batch_size` in all.
  `select_jobs` at the end gives the slots left to the best of the rest; jobs already
  selected count wherever they are now. Without the setting, selection is as before.
- **Drafting and applying during discovery.** The tailoring and applying tools (and
  `gate_jobs`, `stage_documents`) also work from phase `discovery` on, so jobs selected
  early are drafted (still bounded by the endpoint's parallelism limit) and released jobs applied
  to while discovery reads. The run's phase is the earliest stage still open; a stage's
  tools never work after its phase is completed. Applying stays one job at a time with
  the boards' caps and pacing. Before its phase, `next_job` and `next_application` answer
  `wait` with reason `upstream` while earlier stages may still hand them work, instead of
  ending the agent's loop; `wait` lets an agent wait without touching the browser.
- **Stop when the batch is full (#87).** With `early_select_score`, the read stops as
  soon as `batch_size` jobs are selected while sources are left (`get_discovery` state
  `batch-full`, `run_discovery` outcome `batch-full`): the unread sources carry over,
  read first, and the background read completes phases discovery and selection itself, so
  tailoring and applying never wait for a slow board. `get_board_searches` then returns
  `stop` and no searches, and `record_board_postings` is refused: the browser agent stops
  reading the boards.
- **Rounds (#87).** Once applying has drained the round (no job selected, drafting,
  drafted, released or applying), `start_round` puts the same run back into phase
  discovery with a fresh batch of `batch_size`; `start_discovery` reads every source again,
  the carried-over ones first. Jobs the run already has, whatever their state, are never
  selected again (in a later round a changed posting reopens only a job still discovered
  or filtered), so a round selects only new postings. Caps stay per night, and the run
  keeps one summary. `start_round` answers `started` false when the last round selected
  nothing, every job board is stopped or out of applications, or `max_rounds`
  (`pipeline.max_rounds`, default 4) is reached; `get_discovery` and the timings show each
  round's reads.
- **Cheaper board reading (#87).** `check_board_listings` takes the cards of a results
  page (id, title, company, location) and says which job pages to open: a posting known
  from an earlier page, round or night, and a title failing the title or exclusion
  filter, is not opened. It opens nothing and counts no view; pacing and the caps are
  unchanged.
- **Time budget.** A discovery read stops after `discovery_budget_minutes` (default 75);
  reads still running are dropped, and the sources not read carry over to the next run,
  read first. `run_discovery` keeps to the same budget and reports `unread`.
- **Stop and restart.** `stop_run` halts the background read. Jobs keep their states,
  and after `resume_run` (also after a restart) `start_discovery` reads only the sources
  the run has not read yet.
- `get_run_timings` reports wall-clock times per stage: when each phase began, each
  discovery read, the first and last job to enter each state, and when the `batch_size`-th
  job was drafted.

### Model controller and proxy

It works with any OpenAI-compatible endpoint and has no built-in one. Every setting is `AUTOPILOT_MODEL_*`;
the earlier `AUTOPILOT_LISA_*` names (all but the key) are still read when the new one is not set.

With `AUTOPILOT_MODEL_API` set (the endpoint's base URL, for example
`https://openrouter.ai/api/v1`; `otium init model` asks for it), the server runs a proxy on
`AUTOPILOT_MODEL_PROXY` (default `127.0.0.1:4100`). The agent harness uses the proxy as
its model provider, so every model call passes the controller, whatever the harness:

- The proxy adds `AUTOPILOT_MODEL_KEY` to each call, so the harness needs no model key.
- `start_run` and `resume_run` send a warm-up request, so the endpoint's cold start (137 s
  measured) does not fail the first job. Every call to the model endpoint is given up after 300 s.
- No answer, a timeout or a 502/503/504 marks the model endpoint **down**: `next_job` hands out no new
  job (`wait.reason` `model-down`), and the controller checks the model endpoint after 30 s, then twice
  as long each time, at most 10 minutes apart. A model call that finds the model endpoint down waits up
  to 240 s (inside the harness's own 300 s timeout) and is sent again once the model endpoint answers,
  else it gets 503 with `Retry-After`.
- An outage pauses the run, however long it lasts, and never stops it: the checks go on
  every 10 minutes at most, and the run goes on from where it was when the model endpoint answers. The
  Hermes profile retries a model call that finds the model endpoint down with growing waits
  (`agent.auto_recovery_cycles` 200: 15 s, 30 s, then 60 s apart, or the proxy's
  `Retry-After` up to 120 s), so an agent keeps waiting instead of ending its turn. Only
  the user ends the run.
- Parallelism starts at 8 for each run. A 429 or other 5xx halves it (once per 30 s
  burst), and so does a median latency over 30 s across the last calls (at least 5);
  each 5 healthy calls add one back, up to 8. `next_job` gives a new job only while
  fewer jobs are drafting than the limit (`wait.reason` `parallel-limit`); an agent
  always gets its own drafting job back.
- Model chains (#83): text calls go to the first model of `AUTOPILOT_MODEL_MODELS` (a
  comma list, required, no default) that the endpoint has, image calls to the first of
  `AUTOPILOT_MODEL_VISION_MODELS` (optional; without it a screenshot is dropped and the agent goes on).
  The single `AUTOPILOT_MODEL_MODEL` and `AUTOPILOT_MODEL_VISION_MODEL` name a one-model chain. The launcher passes the two lists. Whatever
  model the harness names, the proxy sends the call to its chain's working model: the
  vision chain when the name is in it, the text chain otherwise. When the model endpoint answers a model
  with 400 or 404 "Model not found", the call goes to the next model, and the run keeps
  that one; the warm-up at each run start tries the chain from the first model again. A
  5xx never moves along the chain (it is the busy or down policy above). When no text
  model exists, the model endpoint counts as down with the reason `no model in the chain exists on
  the model endpoint`, and the checks go on until one answers; when no vision model exists, an image
  call gets 400 `vision_model_unavailable` and the session goes on.
- A call with an image that the text model refuses (an error naming the image) is sent
  again to the vision chain.

`get_model_status` shows the state, proxy URL, limit, median latency, warm-up, outage and the
model chains (`models.text` and `models.vision`: chain, active model, models not found);
the run summary names the models in use.
Without `AUTOPILOT_MODEL_API` the controller is off and `next_job` is not paced.

### Over HTTP (the pipeline process)

With `AUTOPILOT_PIPELINE_LISTEN` (host:port) the server serves MCP over Streamable HTTP at
`http://host:port/mcp` instead of stdio (#52). Every request must carry
`Authorization: Bearer $AUTOPILOT_PIPELINE_TOKEN`, compared in constant time; anything
else gets 401 before it reaches a tool, and the server refuses to start without a token of
at least 32 characters. Each MCP session gets its own server over the shared state
database, model controller and browser proxy, as each stdio subprocess did.
`test/pipeline-http.test.ts` drives it through `PipelineHarness` with
`{ transport: "http" }`.

## Hermes adapter

`scripts/otium.sh up` writes a Hermes profile, `otium`, into the Mac's own
Hermes home (`~/.hermes/profiles/otium`, from `src/hermes/main.ts`; nothing else
there is touched). The user starts the night with `scripts/otium.sh run live` (or from a
chat in Hermes.app in that profile), and the `otium-run` skill
([`hermes/skills/`](../hermes/skills/otium-run/SKILL.md)) drives the run through the
pipeline tools only, tailoring with up to 8 delegated agents and applying one job at a
time. From a chat it starts a dry run unless the user asks for a live one.

- **Model**: the endpoint through the pipeline's model proxy (the first model of each chain,
  the text model falling back to the vision one, which the proxy maps to the chain's working
  model; 300 s per call); the profile holds no key.
- **Tools**: the pipeline server (its own process over HTTP, with the launcher's bearer
  token) and Playwright MCP through the pipeline's browser proxy, nothing else. Every
  built-in Hermes toolset that drives a browser, the desktop, a terminal, files, code, the
  web, memory or other services is disabled, for delegated agents too; the installer
  refuses a Playwright URL that bypasses the proxy (over HTTP: anything but the proxy on
  the pipeline's host) and a model URL that is not the pipeline's model proxy.
- **Approvals**: nothing is approved by default, every terminal command is denied, and
  a prompt nobody answers is denied after 30 s. Delegated agents auto-approve
  (`subagent_auto_approve: true`, as the spec says) so none stalls on a prompt; the deny
  rule and the disabled toolsets bind them just the same.
- **Skills**: the orchestration skill and the apply skill from `hermes/skills/`,
  as read-only copies the launcher makes at every `up` (`runs/hermes-skills/`), so
  Hermes's `skill_manage` cannot change them; edit the originals.

[`docs/hermes.md`](hermes.md) records each setting and what was verified against
Hermes. `test/hermes-profile.test.ts` checks the profile the installer writes from the
launcher's environment.

### Other agents

Hermes is the default, not a requirement. The pipeline server owns the run, so any agent
with its tools and the browser tools runs the same night, and the dashboard shows it the
same way:

- **The runbook comes from the pipeline.** Its MCP instructions tell every client to call
  `get_runbook` first; `get_runbook` hands out the same skill files Hermes loads, with a
  note on what "delegate" and "load the skill" mean in a harness without Hermes's words.
- **The dashboard names the agent.** Every tool call is noted with the MCP client's own
  name, per run: Tonight shows who is driving and when it last called, History shows it
  per night, and a call from any agent counts as activity, so Apply now never starts a
  second agent next to one that is at work.
- **Start from the dashboard in another agent.** Settings > Agent, mail and model picks
  Hermes, Claude Code or Codex (`agent.kind`, `AUTOPILOT_AGENT`;
  `AUTOPILOT_AGENT_COMMAND` for another command). Start, Resume and Apply now then run that
  CLI headless with only the two MCP servers connected: Claude Code with `--strict-mcp-config`,
  `--permission-mode dontAsk` and only the MCP tools allowed; Antigravity CLI is not started
  headless (it would approve every tool and cannot leave its own file and web tools out;
  install the plugin and start the night from `agy` itself); Codex in a read-only sandbox. The pipeline token reaches
  Claude and Antigravity through a 0600 config file and Codex through its environment, never
  argv; the review UI reads it from the Keychain when it starts such an agent.
  These use your own Claude, Google or OpenAI account, not the model endpoint. The commands were checked
  with stubs (`test/agents.test.ts`); a full night in each CLI has not been run yet.
- **Or from the agent's own app.** Connect the pipeline (`http://127.0.0.1:8930/mcp`,
  header `Authorization: Bearer <token>`) and the browser proxy
  (`http://127.0.0.1:8932/mcp`) to Claude Code, Claude Desktop, Antigravity CLI, Codex, Cursor
  or any MCP client, then ask it to start tonight's dry run. Settings shows the commands.
  The token is kept in the Keychain (`otium.pipeline-token`); a plain
  `up` makes a new one each time.

## The core's commands

The new core stands beside the current pipeline and does not change it. It has one command
list, and each surface is generated from it, with the same inputs, results and refusal messages.
The separate names (`otium core`, `/core/mcp`, `/api/core`) are temporary: at the end of the
rework, when the current pipeline is removed, these commands become the main CLI commands.

| Surface | Commands | Giving one |
|---|---|---|
| Agent tools | `tools/list` on `http://127.0.0.1:8930/core/mcp` (the pipeline's bearer token; HTTP only) | `tools/call` |
| Dashboard API | `GET /api/core/commands` | `POST /api/core/commands/<name>` with the input as a JSON body; a refusal answers 409 |
| Terminal | `otium core commands` | `otium core <name> --dry-run --reason "..."`; JSON out, a refusal on stderr with exit 1 |

| Command | Input | Effect |
|---|---|---|
| `start_run` | `dry_run`, `reason` | Starts a run, which carries over unfinished jobs and then sources by itself; refused while one is running or stopped, or when preflight fails |
| `preflight` | none | The checklist a run must pass before it starts |
| `stop_run` | `run_id`, `reason` | Stops the running run |
| `resume_run` | `run_id`, `reason` | Resumes a stopped run, and tries failed sourcing again; a closed run is never resumed |
| `close_run` | `run_id`, `reason` | Closes a stopped run for good |
| `get_status` | none | The newest run, how far its sourcing is, and its events |
| `list_postings` | `run_id`, `outcome` | Every posting a run sourced and what became of it, with the reason and the score |
| `list_sources` | | Every source a run may read: its state, when it was last read, what it gave and what failed |
| `set_source` (yours only) | `source`, `on` | Switches a source on or off; switching on also ends a pause |
| `preview_board` (yours only) | `url` | Recognises the application system behind an address and reads the board once; saves nothing |
| `add_board` (yours only) | `url`, `company` | Lists the board so that runs read it; refused when already listed |
| `remove_board` (yours only) | `source` | Takes a listed board out of the settings |
| `list_searches` | | The searches saved per job portal |
| `add_search` (yours only) | `site`, `keywords`, `location` | Saves a search on a portal |
| `set_search`, `remove_search` (yours only) | `search`, `on` | Switches or removes a saved search |
| `open_portal_page` (agents) | `task_id`, `action` | Counts a portal page against its caps and pacing before it is opened |
| `check_portal_listings` (agents) | `task_id`, `cards` | Which of a results page's job pages are worth opening |
| `record_portal_postings` (agents) | `task_id`, `postings` | Takes in postings read on a portal as any source's |
| `report_portal` (agents) | `task_id`, `outcome`, `block`, `reason` | Closes a portal task, read or blocked |
| `set_shares` (yours only) | `preset`, `shares`, `budgets` | Sets the share of the batch and the budget of each kind of source, or takes a country's shares |
| `import_ledger` | `reason` | Takes the tracker and the history of earlier runs into the ledger |
| `list_ledger` | `job_id` | Every entry of the ledger and where the import stands; with `job_id`, that entry and its events |
| `get_board` | none | The newest run as one picture: what each source gave, the jobs at each stage and who is working on which |
| `list_needs_you` | none | Every job that waits for you, where it stopped and why |
| `list_applications` | none | The tracker: every application with its status, contacts, notes, follow-up date, deadline and why it is due |
| `update_application` | `job_id`, `status`, `contacts`, `notes`, `follow_up`, `deadline`, `reason` | Records what happened after applying; only what is given changes |
| `read_replies` | `reason` | Asks the service to read the mailbox for replies now |
| `list_replies` | none | The replies read, the application each answers, those to place, and when the mailbox was last read |
| `settle_reply` | `reply_id`, `job_id`, `reason` | Yours only: places a reply on an application, or on none without `job_id` |
| `get_letter` | `job_id` | The paragraphs of a job's cover letter, and whether it may be edited |
| `edit_letter` | `job_id`, `paragraphs`, `approve`, `reason` | Yours only: rewrites the letter of a job that waits for approval, rebuilds and checks it |
| `add_application` | `company`, `role`, `url`, `status`, `reason` | Adds an application you made yourself; refused when the ledger has the role |
| `run_retention` (yours only) | none | Deletes the artefacts that are due, and says which |
| `export_data` | `folder` | Writes the ledger, the events and the tracker to a folder as JSON and CSV |
| `list_facts` | none | The approved version of the profile and of every story card, and whether your file now says something else |
| `get_fact` | `path`, `version` | One version's text, what it changed and every version before it |
| `import_facts` (yours only) | none | Takes in the profile and every story card as approved versions |
| `save_fact` (yours only) | `path`, `content`, `based_on`, `note` | Approves a new text as the next version |
| `restore_fact` (yours only) | `path`, `version` | Approves an earlier version's text again |
| `export_facts` (yours only) | `folder` | Writes the approved versions into a folder, by default over your files |
| `list_documents` | none | The upload rules, the kept documents with every version, and the rules whose document is missing |
| `import_documents` (yours only) | none | Takes in `documents.yml` and the PDFs it names, once |
| `upload_document` (yours only) | `file`, `content`, `path` | Keeps a PDF as the next version: its content as base64, or a path on this computer |
| `get_document`, `restore_document` (yours only) | `file`, `version` | Opens one version, or takes an earlier one into use again |
| `set_document_rule` (yours only) | `id`, `from`, `file`, `name`, `role_types`, `cover_letter` | Adds or replaces an upload rule |
| `remove_document_rule` (yours only) | `id` | Removes a rule; the document is kept |
| `set_attachments` (yours only) | `name`, `order` | Sets the name and order of the merged PDF |
| `export_documents` (yours only) | `folder` | Writes `documents.yml` and the newest documents into a folder, by default over your files |
| `install_plugin` (yours only) | `harness` | Installs Otium's plugin into `claude`, `codex` or `opencode`, see Plugins |
| `remove_plugin` (yours only) | `harness` | Takes that plugin out again |
| `list_harnesses` (yours only) | none | Claude Code, Codex, OpenCode and Hermes: found on this Mac, plugin installed, last command from events, own browser tools |
| `check_harness` (yours only) | `harness` | Asks Claude Code whether the plugin connects; Codex cannot be asked |
| `get_schedule` (yours only) | none | The schedule that starts a harness headless, and how the last start ended with its log |
| `set_schedule` (yours only) | `harness`, `days`, `time`, `dry_run` | Sets that schedule, see Schedule |
| `remove_schedule` (yours only) | none | Removes it |
| `get_job` | `job_id` | One job's record: its ledger entry, where it stands, every stage it passed and its events |
| `approve_job` | `job_id`, `reason` | Says yes to a job that waits for your approval |
| `skip_job` | `job_id`, `reason` | Passes on a job for good |
| `retry_job` | `job_id`, `reason` | Sends a retrying job on from the stage where it stopped, as if it had never failed |
| `hand_back_job` | `job_id`, `reason` | Gives a job that needed you back, at the stage where it stopped; the reason is your note |
| `list_answers` | none | The answer bank, and the required questions nothing answered with the jobs that wait for each |
| `save_answer` (yours only) | `question`, `answer` | Adds an answer to `answers.yml`; refused when one already answers the question |
| `drop_job` | `job_id`, `reason`, `cause` | Ends a job for a reason |
| `next_task` | `worker` | Agents only: claims the next task, or returns the one held |
| `wait` | `seconds` | Agents only: answers after 1 to 60 seconds, for when `next_task` has nothing yet |
| `renew_task` | `task_id`, `worker` | Agents only: renews the lease |
| `open_board_page` | `task_id`, `url`, `worker` | Agents only, on a route or apply task: counts a job board page against the board's cap and pacing before it is opened |
| `record_route` | `task_id`, `outcome`, `detail`, `block`, `worker` | Agents only: says where a board job is applied to: `page`, `found`, `none` or `blocked` |
| `report_board_block` | `task_id`, `block`, `detail`, `worker` | Agents only: a board checked or blocked an application: it is left alone for 24 hours and the job goes to you |
| `record_job_posting` | `task_id`, `front_matter`, `cover_letter`, `worker` | Agents only: writes `job_posting.md` |
| `run_cv` | `task_id`, `command`, `worker` | Agents only: runs one CV command on the application folder |
| `record_fit` | `task_id`, `judgements`, `verdict`, `reason`, `fix_first`, `worker` | Agents only: writes the fit rows and verdict |
| `build_application` | `task_id`, `worker` | Agents only: `select`, `check-truth`, `build` and `ats-check`, stopping at the first failure |
| `propose_provisional` | `task_id`, `item`, `critical`, `worker` | Agents only: adds a sentence for this application to the library |
| `count_step` | `task_id`, `url`, `worker` | Agents only: counts a page of the application against the runbook's step cap |
| `resolve_questions` | `task_id`, `questions`, `worker` | Agents only: answers screening questions from the answer bank |
| `record_form_value` | `task_id`, `field`, `value`, `required`, `source`, `profile_field`, `lang`, `role_type`, `ref`, `confidence`, `worker` | Agents only: records a value written into the form, with where it came from |
| `ready_to_submit` | `task_id`, `worker` | Agents only: the one clearance to click Submit |
| `record_submission` | `task_id`, `worker` | Agents only: takes the proof from the confirmation page |
| `report_task` | `task_id`, `outcome`, `reason`, `worker` | Agents only: closes the task: `done`, `failed` (retrying, see Failures), `needs_you` or `closed` (the posting is gone) |

Every input is optional, except `company` and `role` of `add_application`, `job_id` of `update_application`, `job_id` of the job
commands, `reason` of `drop_job`, what a fact or document command works on and what a task command works on. A command that changes
something appends an event for each change to `otium.db`:
who gave it (`dashboard`, `cli` or `agent:<client name>`), what changed, why and when. The
database refuses to edit or delete an event.

### Running it

`scripts/otium.sh run dry --core` (or `live --core`), after `up`, starts a run on the new core
instead of the current pipeline. It writes the Hermes profile `otium-core`, whose `pipeline`
tools are `/core/mcp`, and starts Hermes with the `otium-core` skill
(`hermes/skills/otium-core`). The `otium` profile, the schedule, the dashboard's start buttons
and a `run` without `--core` drive the current pipeline.

Both pipelines share the one browser. Of their latest runs, the one changed last says whether
the browser is held off: a run left stopped by one of them does not keep the other's agent out.

The pipeline server posts the new core's news to the same channels, under the same silent mode:
a job that starts to need you, jobs that wait for your approval, a run that stops (with its
counts) and a model that stops answering, each once, also across a restart.

A run of the new core that stops or closes writes `<run>.md` and `<run>.json` into `core` under
`AUTOPILOT_SUMMARY_DIR` (default `runs/summaries`): what was applied with proof, what waits for
you and why, what was set aside or dropped, and the minutes it took.

Retention runs by itself when the pipeline starts, when a run starts and when a job ends, and
with `run_retention` (yours only). A finished job's staged uploads and step screenshots go at
once. Agent logs (`AUTOPILOT_LOGS`, default `runs/logs`), the drafts of skipped and closed jobs
you did not apply to and the unselected postings go after 15 days. Sent CVs and letters, the
confirmation screenshot and page, and the uploads of a job still open are never deleted. Each
sweep that deletes something is logged as an event.

On a company portal that needs an account the applying agent of the new core makes it with the
account address (`pipeline.accounts.address`), has the vaulted password typed and reads the
verification link or code, on the job's own site only (`get_account`, `fill_password`,
`account_outcome`, `use_reserve_address`, `get_verification`; the same vault, mailbox and rules
as the current pipeline). No command returns a password.

A job found on a job board or by the Agentur für Arbeit gets a route task before it is
tailored: an agent follows it in the browser to where it is applied to, and the employer's own
description replaces the listing's. Every board page is counted against that board's cap and
pacing (`open_board_page`). With no way to apply the job is dropped (`no_way_to_apply`), and a
job whose application page another job already has is dropped as `duplicate`; both free their
place in the batch. A login wall, a CAPTCHA or any check stops that board for 24 hours and the
job goes to you; following a job also goes to you after 8 recorded pages. A board's own form
and LinkedIn's Easy Apply are applied to with their runbooks, one application task at a time and
not during a portal read, under the board's application cap. On Easy Apply `ready_to_submit`
first reads the review step and is refused unless it shows the job's own CV, and the browser
lets an agent act on that posting and upload that job's files alone.

Every value an agent writes into a form is recorded with its source (`record_form_value`):
bank, profile and rule values are looked up again, and one written by the agent names what it
rests on. A diversity question is answered only by your answer bank or the "Prefer not to say"
rule; a required one the bank lacks waits for you. `get_job` shows the answers and the proof.

Where no confirmation page comes, the employer's confirmation mail since the Submit click is the
proof: `record_submission` takes it, and a mail that arrives later records a job that was
waiting for you as applied.

### Preflight

`start_run` first runs preflight, and `preflight` runs the same checks without starting anything.
Each check answers with its name, whether it is required, whether it passed and, when it did not,
what is wrong and what to do.

| Check | Passes when |
|---|---|
| `documents config` | `documents.yml` (`AUTOPILOT_DOCUMENTS_CONFIG`) is read and valid |
| `curated documents` | every file its `from: documents` rules name, in every language, is in the documents folder |
| `profile` | the profile has its logistics and skills |
| `tracker` | the tracker opens |
| `model` | `model.api` and `model.models` are set; the endpoint is not called |
| `pipeline token` | the token is in the Keychain (`otium.pipeline-token`) or handed over in the environment |
| `portal <name>` | for each job board in the settings: `otium login` saw it signed in within the last 48 hours |

A failed required check refuses the run start, with each failure and its fix in the refusal. A
failed portal check refuses nothing: the run starts and lists that portal in `leftOut`. Portal
sessions are read from `AUTOPILOT_BOARD_SESSIONS` (default `runs/board-sessions.json`). Resuming a
run does not run preflight again.

### Sourcing and selection

A running run is sourced by the pipeline server itself; no agent asks for it, whichever surface
started the run (the server looks every `AUTOPILOT_CORE_TICK_MS`, default 1000). It first
repeats `import_ledger`, then reads its sources: the company boards in the search settings and
the companies list, the Agentur für Arbeit searches, and every board of the collected set
(`AUTOPILOT_COLLECTED`). A board the set read completely, at most 12 hours earlier, is taken
from it; every other one is read now. The portals are not read yet, and the core keeps no
registry of boards it discovers from postings.

Each posting is checked in turn: one with the same company, title and city as another of the
run is `merged`; a role the ledger has is `known`, with a reason naming the entry; one a hard
filter rejects is `filtered`; the rest are scored. A posting scoring at least
`search.early_select_score` is `selected` at once, while sources are still being read. Sourcing
ends when every source is read, when early selection has filled `search.batch_size`, or after
`search.discovery_budget_minutes`; the best of the scored postings then fill the batch and the
others are `left_out`. Only a selected posting enters the ledger, as a job at the stage
`selected`.

`get_status` shows the sourcing: its state (`sourcing`, `done`, `batch_full`, `out_of_time` or
`failed` with the error), the sources read, those that failed and the postings by outcome.
Stopping the run halts it; resuming goes on with the sources not read yet.

### Tasks and leases

Every selected job gets a tailoring task once its posting is known to be open, also one selected early. `next_task` hands the best-scored
waiting task to an agent, which holds it under a lease of 30 minutes that every command on the
task renews. A holder is the agent, plus `worker` where one agent runs several. A lease that runs out
closes the task and queues a new one for the job, which goes on in the same application folder
with what was recorded. A task command is refused when the task is another holder's, expired,
cancelled or finished, or its run is not running. Skipping, dropping or parking a job cancels its
task, and so does closing the run. Leases do not run out while the run is stopped. While a CV
command runs, other commands on its task are refused, except `renew_task`. A job retried or handed
back while no run is open gets its task when the next run carries it over. The CV commands run `src/cv` (`AUTOPILOT_CV_SCRIPT` names
another script), each stopped after 5 minutes.

### Failures and model outages

A stage that fails (a task reported `failed`, a task that cannot be handed out, the open check,
the gate or staging) parks the job as `retrying` with the cause, and the pipeline server tries it
again after 1, 5 and 15 minutes. The fourth failure at the same stage leaves it parked until you
give `retry_job`. When a preflight check on the documents config, the curated documents or the
profile no longer passes, the job waits for that instead (`waiting for: documents config`), and
every job waiting for it goes on once the check passes. No failure of one job stops the run or
another job. Every park and retry is an event on the job with its cause.

Only an unreachable model pauses a run. The pipeline server asks the model when a run starts or
is resumed, and its model proxy sees every call made through it. While the model is down the run
stays `running` with `paused` saying why, `next_task` hands out nothing, no lease runs out and
a task reported `failed` counts against nothing: its job waits for the model. Sourcing and staging,
which use no model, go on. The run goes on when the model answers again. `run_paused` and
`run_unpaused` are events on the run. A model reached without the proxy is only checked when a run
starts or is resumed.

### The ledger

The ledger keeps one entry per role you have been in touch with, in `otium.db`. A role is the
same by its posting's web address, or by company and role as discovery matches them, so a board
that spells a company differently does not make a second entry.

`import_ledger` reads the tracker (every row, archived ones too) and, from the current pipeline's
state database (`AUTOPILOT_STATE_DB`), the jobs a live run submitted, handed to you or released,
and every job whose Submit was clicked. It reports the rows read and stored per store. A store is
marked as replaced only when it was found and every row read is in the ledger; otherwise the
report names the rows left out and why. Repeating the import adds no duplicates, and takes over
statuses the tracker changed since. Neither old store is changed, and the current pipeline goes on
using them.

`add_application` also writes the application to the tracker, so that runs of the current
pipeline skip the role.

### Live run

The dashboard's home, **Live run**, draws the newest run of the new core as a graph: the sources on
the left, then each stage with the number of postings (sourced, scored) or jobs standing there, and
the side states under them. Each line between stages shows how many jobs of the batch have come
along it. While an agent works for a stage, a light runs round it, a dot travels the line into it
and the agent's name stands on it; above the graph each agent is named with the job it holds. It
reads the board again every 2 seconds. Open a stage for its jobs or postings, and a job for its
path (with what each stage took in and produced), its history, and the decisions on it: approve,
hand back or retry, skip, and drop with a cause. **Columns** shows the same jobs as one column per
stage.

The page starts a dry or a live run (a live one asks first), stops, resumes and closes it, and,
while no run is open, shows the preflight checklist. All of it goes through the core's commands.
The current pipeline's run is under **Current pipeline** in the sidebar.

**Sources** shows, for the newest run, how many sources were read, what each gave and took of the
batch, and the boards that could not be read. Which sources are read is set under Settings.

### Needs you and Applications

The dashboard's **Needs you** page lists the jobs of the new core that wait for you above the
current pipeline's, each with Approve or Hand back (with a note) and Skip: the commands
`approve_job`, `hand_back_job` and `skip_job`.

**Applications** is the tracker view of the ledger: every entry that is `Submitted`, `Applied`,
`Replied`, `Interviewing`, `Offer`, `Rejected`, `Ghosted` or `Withdrawn`, yours and Otium's.
`update_application` sets a status (all of these but `Submitted`), contacts, notes, a follow-up
date and a deadline; each thing that changes is an event, and the status and note are written to the tracker too.
Read the tracker (`import_ledger`) takes in what the current pipeline wrote since. The list is
searched and filtered by status and by who applied. An application is due, and listed under
**Due now**, when its follow-up date has come (`follow_up`), when its deadline is within 3 days or
past (`deadline`), or when it is still `Submitted` or `Applied`, has no follow-up date and
`pipeline.tracker.follow_up_days` days have passed since it went out (`no_reply`). A rejected,
ghosted or withdrawn application is never due. **Export** writes everything to a folder (`export_data`).

### Source switches and health

A run reads every source that is `on`. The sources are the company boards of the settings, the
Agentur für Arbeit searches and the boards of the collected set; `list_sources` names each as
`system:board`. You switch one off or on with `set_source` or on the **Sources** page. A source
that gives nothing but an error in three runs in a row is `paused` with the reason, and stays so
until you switch it on, which also forgets the failures. A read that gave some postings counts as
no failure. A resumed run does not read a source again, so a run counts once.

### Job portals

An agent reads the portals, in Otium's browser, signed in as you (`otium login`). A **saved
search** is a portal, keywords and a place; until you first change them they are every keyword of
the job board settings on every board named there. When a run starts sourcing, each portal with a
search switched on becomes a task, handed out by `next_task` before the jobs' tasks, one at a time
and never while an application is in the browser. The agent counts every page with
`open_portal_page` (the caps and pacing of `pipeline.caps`), asks `check_portal_listings` which
cards to open and hands the postings to `record_portal_postings`, where they meet the ledger,
filters, scoring and shares like any source's, early selection included. Sourcing ends once the
portals are reported, the batch is full or `search.discovery_budget_minutes` have passed; an
agent that never takes the task therefore delays the batch by that long.

A portal that is not signed in is left out of the run, which names it. A login wall, CAPTCHA or
warning reported with `report_portal` blocked stops that portal for 24 hours and no other; three
blocked runs in a row pause it until you switch it on. An application that has to go through a
portal's own form still waits for you.

### Your own boards

Paste a career page or the address of a company's board on the **Sources** page, or give it to
`preview_board`. An address of a known applicant tracking system is recognised as it is; any other
`http` or `https` page is opened once and searched for a link to, or an embed of, such a board
(the first one found counts). The board is read once and its postings shown; nothing is saved until
`add_board`, which lists it with your companies. A board already listed there or among the search
sources is refused. `remove_board` takes a listed board out again; a board that only the collected
set has cannot be removed, only switched off.

### Shares and budgets

A batch is divided between three kinds of source: job portals, the Agentur für Arbeit and company
boards (your own, those of the settings and the collected set). Selection first fills each kind's
share with its best fresh jobs, then gives the slots a kind could not fill to the next best jobs of
any kind. Only the kinds a run reads divide the batch, in proportion: while the new core reads no
portal, the other two split it. Early selection stays within a kind's share, so a kind read fast
cannot take another's slots. A **budget** is the most fresh postings (those that pass the ledger
and the filters) a run takes from a kind; once spent, the kind's other sources are not read and
further postings are filtered with that reason. A slot a closed posting frees goes to the next best
job of any kind.

The starting shares are Germany's: portals 70, Agentur für Arbeit 20, company boards 10. Change
them on the **Sources** page, under Settings or with `set_shares`; `--preset=germany` puts them
back and removes the budgets.

### Employer replies

The service that has the mailbox (the pipeline server, with the settings of
[mail](setup/mail.md)) reads it every 30 minutes, and at once after `read_replies`. It opens only
mail to the account address, the reserve or your profile's email, from a sender that can be an
employer of an application of the last 90 days, and each mail once. A mail whose subject is about a
portal account (verifying an address, a code, a password reset) answers no application. A rejection moves the
application to `Rejected`, an interview invite to `Interviewing`, another reply from the employer
to `Replied`; a confirmation changes nothing, and so does a mail that would move an application
backwards or that is older than one already applied. An offer is not read from mail: set it
yourself. A mail that reads two ways or fits several applications is listed on the Applications
page until you place it. The event of a change names the mail; its text is not stored.

### Editing a letter

While a job waits for your approval, `edit_letter` rewrites paragraphs of its cover letter
(`paragraphs`: the `index` from `get_letter` and the new `text`; an empty text takes the paragraph
out) and runs `check-truth`, `build` and `ats-check` again. The facts rule holds your wording too:
words may be cut and listed synonyms swapped, a new claim is refused with what the check said, and
the application folder is left as it was. The job cannot be approved while an edit runs. With
`approve` the job is approved once the edit passes. Screening answers are chosen while the form is
filled in, after the approval, so there is nothing of them to edit here.

### Export

`export_data` writes `ledger`, `events` and `tracker`, each as `.json` and `.csv`, with every entry,
event and tracker row, archived ones too. `folder` is an absolute path to a new or empty folder, so
that nothing is overwritten; without it a new folder under `exports/` in the user data directory is
used. The files are readable by you only, and hold nothing of the settings or the Keychain. In the
CSV a value that a spreadsheet would run as a formula starts with `'`; the JSON has it as it is.

### Profile and stories

`import_facts` takes `profile/personal_profile.yml` and every `stories/*.yml` of the user data
directory into `otium.db` as approved versions. Repeating it adds nothing for a file that says
what is approved, and it changes no file. From the first import on, the new core reads the
approved versions: its checks, sourcing, tailoring and answers see them whatever your files say.
For CV commands they are laid out under `.approved/` in the user data directory, with the rest of
the directory linked beside them. The current pipeline keeps reading your files.

Only you change a fact, on the **Profile and stories** page or with `save_fact` and
`restore_fact`. A text that cannot be read, or one edited from a version that has moved on, is
refused. An agent can read the facts and propose a sentence for one application
(`propose_provisional`); it cannot write a fact. `export_facts` writes the approved versions back;
a file it replaces is copied beside it as `<name>.before-export-<time>`. Editing a file by hand
changes nothing until you import again; the page marks it as differing.

### Documents

`import_documents` takes `documents.yml` and every PDF its rules name from the documents folder
into `otium.db`, once; a named file that is missing or cannot be used is listed. From then on the
new core's preflight and staging read the kept rules and the newest version of each document,
copied into `.approved-documents/` in the user data directory, and editing the files by hand
changes nothing there. The current pipeline keeps reading your files.

Upload and assign them on the **Documents** page. Only a PDF of at most 10 MB that can be merged
is taken. A replaced document keeps its earlier versions, each of which can be opened and taken
into use again. Preflight names every rule whose document is missing, and no run starts until
each has one. Without a `documents.yml`, rules can be made without an import. Only you change
documents and rules; `export_documents` writes them back, keeping a copy of every file it
replaces.

### Plugins

`install_plugin` puts the same skills (`otium-core` and `apply`, byte for byte those in
`hermes/skills`) and the address of the service and of the browser into Claude Code or Codex, with
the harness's own commands. Installing again replaces the earlier install; `remove_plugin` takes
it out. No model is chosen and the pipeline token is written nowhere.

- **Claude Code**: a marketplace in `.plugins/claude` in the user data directory, added and
  installed for your user as the plugin `otium-core`, with the servers `otium` and `browser`.
  Each time Claude Code connects, the plugin reads the token from the Keychain item
  `otium.pipeline-token` (macOS may ask once to allow it).
- **Codex**: the skills are copied to `~/.agents/skills` and the servers `otium-core` and
  `otium-browser` added with `codex mcp add`. Codex reads the token from
  `AUTOPILOT_PIPELINE_TOKEN`, which must be set when it starts. A skill of the same name that is
  not Otium's is not overwritten.

The **Agents** page lists Claude Code, Codex, OpenCode and Hermes that are found on the Mac, with
whether the plugin is installed (from the install event and the files it put there), when the
agent last gave a command (from the events, by the client name it connected with), a warning
when it has a browser tool of its own (read from its config, never written) and a button to
install, check the connection or remove, each after a confirmation. Hermes is listed
but set up as before, by `scripts/otium.sh run --core`.

- **OpenCode**: the same skills in `~/.agents/skills`, which it shares with Codex (removing one
  keeps them for the other). Otium shows the entry for your `opencode.json` and never writes
  that file. OpenCode cannot be scheduled.

The current pipeline's `otium` plugin is left as it is. The server's address comes from
`AUTOPILOT_PIPELINE_MCP_URL` (default `http://127.0.0.1:8930/mcp`, of which `/core/mcp` is used)
and the browser's from `PLAYWRIGHT_MCP_URL` (default `http://127.0.0.1:8932/mcp`).

### Schedule

`set_schedule`, or the Agents page, has launchd start Claude Code or Codex headless on the chosen
days at a time (this Mac's time) to work a run: a dry run unless `dry_run` is false. It is the
launchd job `dev.otium.core-run`; the current pipeline's `dev.otium.nightly` is not read or
changed. Install the plugin into the harness first. No model is chosen: the harness uses its own.

launchd runs a small script in `.schedule` in the user data directory, which reads the pipeline
token from the Keychain, starts the harness and records how it ended. The output goes to
`.schedule/run.log`; a start that failed is shown with the end of that log. The Mac must be awake
at the time, and the service must answer when the harness connects (the on-demand start does that).

### Job stages

A job in the pipeline moves through `sourced`, `scored`, `selected`, `checked_open`,
`tailored`, `gated`, `staged`, `applying` and `applied`; its state is the last stage it reached.
It may leave them as `needs_you`, `retrying` (with what it waits for), `closed` (the posting is
gone) or `skipped`. A job that waits goes back only to the stage where it stopped. `applied`,
`closed` and `skipped` are final. Any other move is refused, with the same message on every
surface. Sourcing takes a job to `checked_open`, a tailoring task to `tailored`, the gate and staging
to `staged`, and an applying task to `applied`.

### Gate, staging and approval

The pipeline server gates every tailored job of the running run itself. A job is released when its
fit verdict is `apply` with no must-have missing, its truth and ATS checks passed and it needed no
critical new text; any other is `gated` and then `needs_you`, with the reasons. A released job is
staged: the CV, the letter and the curated documents are copied into
`{AUTOPILOT_STAGING}/{job id}/` as `documents.yml` says, and the job is `staged`. A job whose
staging fails goes on from staging when it is retried (see Failures); it is not tailored again.

Before a submit you are asked in the cases the `pipeline.approval.*` settings switch on: by
default only the first application through an application system Otium has not used before (the
runbook that covers the posting, else its job board or host). A job that waits for your approval,
held by the gate or before its submit, goes on with `approve_job` or ends with `skip_job`;
`hand_back_job` is refused for it. An approved job is not asked about again.

### Open check and carry-over

A posting read in this run, or at most 6 hours earlier, goes to `checked_open` as it is selected.
An older one is asked for first, by the closed-posting rules of its runbook; the same happens to a
job that has waited that long for tailoring. A closed posting is dropped as `closed`, and once the
run has sourced, the best job selection left out takes its slot. At apply time the application page
is the check: the agent reports the task `closed`.

A new run first carries over every job that is not applied, closed or skipped: it keeps its stage,
and counts against `search.batch_size`, so sourcing fills only the free slots.

### Applying

A staged job gets an applying task; only one is held at a time, since there is one browser.
`next_task` hands the runbook, the apply URL, the staged documents and the personal fields.
On a job you handed back it also hands your note.
`ready_to_submit` clears the single click on Submit; in a dry run it says not to click, and the
reported job stays `staged`. `record_submission` takes the proof through the browser proxy: the
page must be the runbook's confirmation on the job's own site. Only then does `done` take the job to
`applied`, which writes the tracker row as Submitted. Once Submit was cleared, the job is never
cleared again, and a task that fails goes to `needs_you` rather than being retried. Proofs are saved
in `{AUTOPILOT_PROOF}/core/{run}/{job}/`.

Not yet in the core: applying on job boards (such a job waits in needs you to be applied to by
hand), portal accounts and verification mail, and a confirmation mail as proof.

The causes of `drop_job` are `other` (the default), `already_applied` (the ledger and the
tracker then have the role as Applied), `posting_closed` (the job is closed), `no_way_to_apply`
and `duplicate`.

## Mock application site

`npm run mock-site` serves Greenhouse-, Workday- and Personio-style application flows
and LinkedIn-, XING-, StepStone- and Indeed-style job-board pages (`/boards/{site}`)
on `http://127.0.0.1:4319` (`MOCK_SITE_PORT`, `MOCK_SITE_HOST`), with a test mailbox at
`/mailbox` and recorded submissions at `/__mock/submissions`. Each runbook rule (upload
order, review versus success page, hidden duplicate Submit, step cap) has a flow that
exercises it. The flows and the inspection API are described in
[`docs/mock-site.md`](mock-site.md); the acceptance run against it in
[`docs/acceptance.md`](acceptance.md).

## Running on the Mac

Everything runs as plain processes on the Mac, started by the launcher, all on
127.0.0.1 only; there is no Docker:

```bash
scripts/otium.sh up        # collected set, start the processes, keep the Mac awake while a run runs
scripts/otium.sh run live  # start tonight's run through Hermes (or `run dry`)
scripts/otium.sh status    # which processes run
scripts/otium.sh stop      # stop the run now (as the review UI's Stop button)
scripts/otium.sh down      # stop every process; state in runs/ is kept
scripts/otium.sh on-demand install   # or: let the first Hermes chat start everything (below)
```

| Process | Runs | Secrets |
| --- | --- | --- |
| `pipeline` | the pipeline MCP server over HTTP on 8930 (bearer token), its model proxy on 4100 and browser proxy on 8932; runs the CV commands (`src/cv`) | the model endpoint, Mailflare and vault keys from the Keychain, the pipeline token |
| `browser` | Playwright MCP 0.0.86 on 8931 (selectors match visible elements only, `scripts/playwright-mcp.json`), driving the Mac's Google Chrome with a profile of its own (`runs/browser-profile`); uploads come from `runs/staging` | none |
| `review` | the review UI on 6090 with the morning review | none |
| Hermes | the Mac's own Hermes Agent in the `otium` profile | the pipeline token, in the profile's `.env` (0600) |

Pid files and logs are in `runs/services/`; the state database, run summaries, proof,
logs, staged uploads and the vault are in `runs/`. The launcher reads the model,
Mailflare and vault secrets from the login Keychain (`security find-generic-password`)
and exports them to the pipeline process only; each `up` also generates a random
pipeline token (`AUTOPILOT_PIPELINE_TOKEN`) that only the pipeline and the Hermes profile
get. `AUTOPILOT_DATA` names the user data directory (default `user/` in this repository;
`AUTOPILOT_RESUMES_DIR` is its older name). `AUTOPILOT_DATA` and the other folders can go in `autopilot.env` in
the repository root (gitignored; [`examples/autopilot.env`](../examples/autopilot.env) shows
the format), which the launcher reads for whatever the environment leaves unset, so an
on-demand start by launchd gets them too.

The Mac is kept awake, at any hour, for as long as a run of either pipeline runs (`up --until HH:MM` holds it longer): the pipeline holds `caffeinate` (`AUTOPILOT_KEEP_AWAKE`, `src/pipeline/awake.ts`)
from the run's start or resume until it finishes or is stopped, or the stack goes down.
A run that hangs while running keeps the Mac awake until it is stopped. This works on
power only, and does not stop the sleep that closing the lid causes.

### On-demand start (#105)

With `scripts/otium.sh on-demand install` there is nothing to start by hand: launchd
holds the ports Hermes and the browser use (8930, 8932, 4100, 6090, on 127.0.0.1), and
the first connection to one (a Hermes.app chat in the otium profile, the review UI,
a notification's link) starts the stack (`up --on-demand`, no collection fetch) in a few
seconds; launchd runs `scripts/on-demand-relay.sh` once per connection, which starts the
stack when it is down, one start at a time, and relays the bytes with `nc` to the
service, which then listens 10000 ports higher. The stack stops itself (`down`) once no
request reached it for `AUTOPILOT_IDLE_DOWN_MINUTES` (default 60; every request touches
`runs/services/activity`), no run is running and no Hermes the launcher started works.
While it is down none of its processes run (it uses about 130 MB while up). The review
UI polls only while its tab is in view, so a tab left open does not keep it up.

- The pipeline token is kept in the Keychain (`otium.pipeline-token`) instead of a fresh
  one per `up`: a Hermes chat reads the profile before the stack it starts is up.
- The pipeline's servers accept their launchd port as their own Host
  (`AUTOPILOT_FRONT_PORTS`); every other Host is still refused.
- Both repositories must be outside `~/Desktop`, `~/Documents` and `~/Downloads`: macOS
  does not let a launchd job read those folders. They live in `~/Code`.
- `scripts/otium.sh down` stops the stack until the next connection;
  `scripts/otium.sh on-demand uninstall` removes the launchd jobs and the token, and
  `up` works as before.

Before starting the processes, `up` fetches the newest collected set (dispatching a
collection first when the newest is 3 or more hours old) and reads the sources it skipped
or could not read on the Mac (`npm run collect -- complete`); when the set is missing or
more than 12 hours old (`npm run collect -- fresh FILE`), it reads every public board on
the Mac with the same adapters (`npm run collect -- collect`) instead. The set the Mac had
before is kept as `runs/collected/previous.json.gz` for first-seen times and reusable
details.

The agent's Chrome does not take the focus from what the user is doing (#106,
`AUTOPILOT_KEEP_FOCUS=1`, set by the launcher): around each agent browser call the browser
proxy notes the app in front (`lsappinfo`), and when Chrome came to the front during the
call (its launch, a tab brought forward) the app the user was in is activated again (`open
-b`). Chrome keeps working behind other windows, since Playwright starts it without
background throttling. When the user was in their own Chrome nothing is done (both Chromes have
one bundle id). Resolve in the review UI still brings the job's tab to the front.

What keeps the agent contained without Docker: Hermes has no terminal, file, code, web or
browser tool of its own (every such toolset is disabled and every approval denied), it
reaches Chrome only through the redacting browser proxy, which uploads only files under
the staging folder (links followed, on every site) and opens only http(s) pages, its
skills are read-only copies, and it never holds the model, Mailflare or vault keys. The
pipeline, the model proxy and the browser proxy refuse any request from a web page (an
`Origin` or cross-site `Sec-Fetch-Site` header, or a Host that is not their own address,
as in DNS rebinding), so no site open in a browser on the Mac can use them. What Docker added and this setup does not have: a network
allowlist for the pipeline and a Chrome that cannot see the Mac's files.

### Keep going (a loop in the day)

The review UI's **Keep going** runs live again and again with random pauses until you stop it,
for a computer that stays on while you are out: [`docs/setup/keep-going.md`](setup/keep-going.md).
A run started from the dashboard reads the newest collected set first.

## Acceptance run

`scripts/otium.sh acceptance [--live]` runs Hermes against the mock application site
instead of real postings, on the same inputs every time: processes of their own on other
ports (review on 6091), the mock site and a fake Mailflare, its own Chrome profile and
state, discovery reading the mock site's APIs, a Hermes profile of its own
(`otium-acceptance`), and a scratch copy of the fictional user in
`examples/user-data` under `runs/acceptance`. Your own data is never read and no notification
is sent. A live run is a night, then the user's morning (solve, answer, hand back) with the
same agent resuming. It prints pass or fail per criterion, writes a result record, and when
it passes keeps only that record in `runs/acceptance-results/`; `acceptance clean` removes
that too. See [`docs/acceptance.md`](acceptance.md).

## More settings

Settings that the sections above do not cover. Defaults are in the code that reads them; the file header of each module only points here.

- `AUTOPILOT_CLAUDE_COMMAND`, `AUTOPILOT_CODEX_COMMAND`, `AUTOPILOT_OPENCODE_COMMAND` (defaults `claude`, `codex`, `opencode`): the harness `install_plugin` runs and the Agents page looks for; Hermes is `AUTOPILOT_HERMES_COMMAND`.
- `AUTOPILOT_LAUNCH_AGENTS` (default `~/Library/LaunchAgents`) and `AUTOPILOT_LAUNCHCTL` (default `launchctl`): where a schedule's launchd job is written and what loads it.
- `AUTOPILOT_MODEL_TIME_SCALE` (default `1`): runs the controller's clock faster, for tests.
- `AUTOPILOT_LINKEDIN_BOARDS`, `AUTOPILOT_XING_BOARDS`, `AUTOPILOT_STEPSTONE_BOARDS`, `AUTOPILOT_INDEED_BOARDS`: replace a job board's origin in its search pages (the mock site's `/boards/{site}`).
- `AUTOPILOT_MAIL` (`imap`, `mailflare`, `none`): chooses the mailbox when both are set (`src/accounts/mail.ts`).
- `AUTOPILOT_NOVNC_URL` (default: no noVNC link, since Chrome runs on the Mac) and `AUTOPILOT_REVIEW_URL` (default `http://127.0.0.1:6090/`): the links the message carries. While the user holds a tab (review UI Resolve) or after the run was stopped, the browser proxy refuses every call.
- `AUTOPILOT_KEEP_AWAKE=1` (set by the launcher): while the latest run of either pipeline is running, the pipeline server holds `caffeinate` (`src/pipeline/awake.ts`), whatever the hour, and lets go when the run finishes or is stopped. `-w` ties it to the pipeline, so `down` or a crash lets the Mac sleep too. `-s` holds only on AC power.
- `AUTOPILOT_ACTIVITY_FILE`: touched by every request a local server answers (at most every 30 seconds per process), so the stack counts as in use.
- `AUTOPILOT_KEEP_FOCUS=1` (set by the launcher on the Mac): gives the focus back to the app the user was in whenever an agent browser call brought Chrome to the front.
- `AUTOPILOT_CLOSE_TABS=0`: keeps every browser tab when a run ends. By default the tabs no job needs any more are closed (the needs-you and applying ones stay), to keep Chrome's memory down.
- `AUTOPILOT_TAILOR_GONE_SECONDS` (default `180`): how long selected jobs may wait with nothing drafting before the tailors are taken to be gone.
- `AUTOPILOT_LONG_POLL_SECONDS` (default `45`; `0` answers at once): how long `next_job` and `next_application` hold an empty answer before returning it.
- `AUTOPILOT_GUARD_KEY`: no default. The key of the collection leak check (src/collect/guard.ts). At least 32 characters; in GitHub Actions it is the secret `COLLECTION_GUARD_KEY`, given only to the leak check step. `collect check` and `collect guard` hash personal terms with it and fail without it.
- `PLAYWRIGHT_MCP_URL`: required, no default. Playwright MCP as the pipeline's browser proxy serves it. Refused unless it is `AUTOPILOT_BROWSER_PROXY`, and refused over HTTP unless it is on the pipeline's host.
- `AUTOPILOT_MODEL_URL`: the model base URL in full; used instead of `AUTOPILOT_MODEL_PROXY`.
- `AUTOPILOT_PIPELINE_MCP_URL`: the pipeline server over HTTP, with the bearer token in `AUTOPILOT_PIPELINE_TOKEN`, which must then be set (the launcher's way). Unset: Hermes starts the pipeline as a stdio subprocess (development).
- Hermes adapter: `AUTOPILOT_APP`: default this checkout. Where this repository is installed; the pipeline server and the orchestration skill are there.
- Hermes adapter: `AUTOPILOT_RUN_SKILLS`: default `hermes/skills` in the app. The skills folder with the orchestration and apply skills; the launcher passes a read-only copy, `runs/hermes-skills/run`.
- Review UI: `AUTOPILOT_REVIEW_LISTEN`: default `127.0.0.1:6090`. Where it listens, `host:port`; port 0 picks a free one.
- Review UI: `AUTOPILOT_REVIEW_HOSTS`: further host names it answers to, comma-separated.
- Review UI: `AUTOPILOT_REVIEW_STATIC`: default `web/dist` next to `src/`. The built web app.
- Apply now: `AUTOPILOT_HERMES_COMMAND`: default `hermes`. Started detached by Apply now.
- Apply now: `AUTOPILOT_HERMES_PROFILE`: default `otium`. The Hermes profile Apply now starts it with.
- Apply now: `AUTOPILOT_SERVICES_DIR`: default `runs/services`. Where the pid and log of that process go, as `AUTOPILOT_HERMES_NAME.pid` and `.log`, where `scripts/otium.sh status` and `down` find them.
- Apply now: `AUTOPILOT_HERMES_NAME`: default `hermes`. The launcher's name for the process.
- Apply now (auto-apply check interval in ms): `AUTOPILOT_AUTO_APPLY_MS`: default 15000. How often that is checked.
- Settings: `AUTOPILOT_ENV_FILE`: default `autopilot.env` in the repository. Imported into the settings at the first start, then not read for settings; it still holds `AUTOPILOT_DATA` and the other folders.
- `AUTOPILOT_PIPELINE_TOKEN_KEYCHAIN=1`: set by the launcher on the real stack: the review UI reads the pipeline token from the Keychain when it starts an agent. The acceptance stack gives a file of its constant token (`AUTOPILOT_PIPELINE_TOKEN_FILE`) instead.
- Review UI schedule: `AUTOPILOT_LAUNCHER`: default `scripts/otium.sh`. Writes the daily schedule.
- Review UI schedule: `AUTOPILOT_LAUNCH_AGENTS`: default `~/Library/LaunchAgents`. Where the schedule's launchd job is written.
- `AUTOPILOT_NOTIFY=mac`: the launcher's default. Posts a macOS notification instead, which opens the job in the review UI when clicked.
- `AUTOPILOT_TERMINAL_NOTIFIER`: with `AUTOPILOT_NOTIFY=mac`, names the terminal-notifier command (a name on PATH, or a path).
- `MOCK_SITE_LIST_UNLISTED=1`: list every job-board posting in the search results. The acceptance run sets it (`docs/acceptance.md`).
- `MOCK_SITE_LOCAL_LINKS=1`: point job-board links to a mocked ATS at the mock site's own flows. The acceptance run sets it.
- `MOCK_SITE_ONLY=scenario`: list only the postings the acceptance scenario runs (`src/acceptance/scenario.ts`); the others are still served at their own addresses.
- `MOCK_SITE_URL` (default `http://127.0.0.1:4319`): the mock site's origin, read by the fake Mailflare server.
- `MOCK_MAILFLARE_PORT` (default `4320`), `MOCK_MAILFLARE_HOST` (default `127.0.0.1`): where the fake Mailflare MCP server listens.
- `MOCK_MAILFLARE_KEY` (required): the bearer key the fake Mailflare accepts; the pipeline's `MAILFLARE_MCP_KEY`.
- `MOCK_MAILFLARE_MAILBOXES` (required): comma-separated addresses the key may read.
- `AUTOPILOT_LISA_<name>`: the earlier names of the model settings, from when the author's university model was the only endpoint. Still read when the `AUTOPILOT_MODEL_<name>` one is not set.
- `AUTOPILOT_BOARD_SESSIONS`: default `runs/board-sessions.json`. The login preflight's result; start_run stops the boards it says are signed out.
- `acceptance-check` options (`node src/acceptance/check-main.ts`, run by `scripts/otium.sh acceptance-check`): `--site URL`; `--data DIR` the user data directory the run wrote (default `AUTOPILOT_DATA`, else `runs/acceptance/data`); `--pipeline PATH` the acceptance pipeline.yml, for the LinkedIn cap (default `runs/acceptance/config/pipeline.yml`; the default config's cap when missing); `--review URL` the review UI, for the dashboard criterion (default `http://127.0.0.1:6091`); `--stage night|morning` (default night; morning is after `morning.ts` acted and the agent resumed); `--morning PATH` what morning.ts wrote (default `runs/acceptance/morning.json`); `--result PATH` where to write the result record, the stage's criteria merged into it; `--agent`, `--agent-version`, `--model`, `--effort`, `--commit`, `--started` what the record says ran it; `--keep-dir DIR` a folder the record is also copied to, named by date, agent and model, with the agent's final answer (`--answer FILE`) beside it. Prints one line per criterion; exits 1 when any fails.
- `AUTOPILOT_ACCEPTANCE_DIR` (acceptance pipeline): where `src/acceptance/pipeline.ts` writes the acceptance configs; default `runs/acceptance/config`. It then points `AUTOPILOT_SEARCH`, `AUTOPILOT_PIPELINE` and `AUTOPILOT_COMPANIES` at the files it wrote and starts the pipeline server as usual. The inputs are fixed ones from the repository (the frozen `src/acceptance/fixtures/search.yml` and `examples/user-data/pipeline.yml`); the user's own search.yml and pipeline.yml are never read.
- `launch.ts` usage: `node src/acceptance/launch.ts --agent claude --model opus --effort high --dir <folder> --message <text>`; `--check` only checks the choice. Exit codes: 0 the agent finished, 2 the choice cannot be run, 3 the agent cannot be started unattended (the instructions are printed so the user starts the night in their own agent).
- `morning.ts` usage: `node src/acceptance/morning.ts [--review URL] [--site URL] [--data DIR] [--out PATH]`. Writes its steps to `runs/acceptance/morning.json`; exits 1 when a step failed.
- `HERMES_HOME`: Hermes home directory. Default `~/.hermes`; `otium.sh up` writes the otium profile into `profiles/otium` there.
- `AUTOPILOT_CLOCK`: `HH:MM:SS`. Fixes "now" for the seconds-until-HH:MM calculation in `scripts/otium.sh`, for tests.
- `AUTOPILOT_ACCEPTANCE_KEEP`: set to `1` to keep an acceptance run's scratch state, Chrome profile, service logs and Hermes profile sessions even when the run passed (a failed run keeps them anyway).
