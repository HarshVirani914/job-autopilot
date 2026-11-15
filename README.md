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
| `run_discovery` | In `discovery`: fetch job boards (default: the sources in `search.yml`) through the per-host limiter, store their postings and add them as jobs; skip what the tracker has, filter with the reason, score the rest |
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
`search.yml` (or `run_discovery`) can add `company: "Name"`, which replaces what the
source says, so the tracker and cross-source merging match. Personio names the
company only where the account sets a subcompany.

All of these are read without an API key or login. Workable is read from the JSON
behind its careers widget, not from its XML feed: that feed is one file with the jobs
of every Workable customer (more than 600 MB), so it cannot be read per company.
softgarden's and d.vinci's public lists were confirmed on 2026-11-15 (issue #9).

The Bundesagentur Jobsuche API is unofficial: it is read with the public client id
(`X-API-Key: jobboerse-jobsuche`), at low volume, and a search that fails is reported
with its error without failing the run. Its searches come from the `bundesagentur`
block of `search.yml`: each keyword in each place within `radius_km`, and each keyword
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

**Rate limiting.** Every request goes through a per-host limiter, set by `rate_limit`
in `search.yml`: at most `concurrency` requests at once and `requests_per_second`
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

Other settings: `AUTOPILOT_GREENHOUSE_API`, `AUTOPILOT_LEVER_API` (both regions),
`AUTOPILOT_ASHBY_API`, `AUTOPILOT_SMARTRECRUITERS_API`, `AUTOPILOT_WORKDAY_API` (in
place of each tenant's own origin), `AUTOPILOT_JOIN_API`, `AUTOPILOT_WORKABLE_API` and
`AUTOPILOT_PERSONIO_API`, `AUTOPILOT_RECRUITEE_API`, `AUTOPILOT_SOFTGARDEN_API`,
`AUTOPILOT_DVINCI_API` (each a template whose `{board}` is the account name, as in
`https://{board}.recruitee.com`) and `AUTOPILOT_BUNDESAGENTUR_API` (the Jobsuche
service base) override the source API base URLs, and
`AUTOPILOT_NOW` fixes the clock to an ISO timestamp (tests use them).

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
- The Bundesagentur client (`src/discovery/bundesagentur.ts`) is written new from the
  OpenAPI description in [bundesAPI/jobsuche-api](https://github.com/bundesAPI/jobsuche-api)
  (no licence stated; its description was read, no code was copied).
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
