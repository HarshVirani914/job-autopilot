# Acceptance run (issue #73)

Real Hermes on real LISA on the Mac, applying against the mock application site
([`docs/mock-site.md`](mock-site.md)) instead of real postings, then a checker that says
pass or fail per criterion. It is the first step of the staged rollout (#30).

```bash
scripts/autopilot.sh acceptance            # dry run: stops at every Submit
scripts/autopilot.sh acceptance --live     # live: submits, to the mock site only
scripts/autopilot.sh acceptance-check      # the table again, while its processes run
scripts/autopilot.sh acceptance-down       # stop the acceptance processes
```

`acceptance` needs what `up` needs (Node 26, Google Chrome, Hermes, the Resumes
repository, the apply skill, the Keychain secrets for LISA and the vault; not
Mailflare's). It:

1. Stops any earlier acceptance processes (their names start with `acceptance-`; the
   real ones are never touched) and deletes `runs/acceptance/`.
2. Makes a scratch copy of the Resumes folders in `runs/acceptance/resumes/`: `profile`,
   `stories`, `library`, `config` and `cv` (its `node_modules` linked, since the cv
   scripts find the repository from their own path), and `applications/` with only the
   real `tracker.yml` and `TRACKER.md`. Tailoring, the tracker script and the review UI
   write there; the real Resumes repository is never written.
3. Starts the mock site (4319), the fake Mailflare (4320), Playwright MCP with a Chrome
   profile of its own (8941), the pipeline (8940, browser proxy 8942, LISA proxy 4110)
   and the review UI (6091), so it can run next to the real processes, and writes a Hermes
   profile of its own, `job-autopilot-acceptance`.
4. Sends Hermes one message
   (`hermes -p job-autopilot-acceptance chat -Q -s job-autopilot-run -q "Start a dry run now. ..."`;
   with `--live`, "Start a live run now ..."), which runs the whole night with the
   `job-autopilot-run` skill and returns when it is done. Its answer is saved to
   `runs/acceptance/hermes-{time}.log`. The Mac is kept awake meanwhile.
5. Runs `acceptance-check`.

Watch it in the Chrome window it opens and the review UI (`http://127.0.0.1:6091/`).
Logs are in `runs/services/acceptance-*.log`.

## What the acceptance run changes

| | Real run | Acceptance run |
| --- | --- | --- |
| State, Chrome profile, Hermes profile | `runs/`, `runs/browser-profile`, `job-autopilot` | `runs/acceptance/`, fresh each run, `job-autopilot-acceptance` |
| Ports | 8930 to 8932, 4100, 6090 | 8940 to 8942, 4110, 6091 |
| Discovery | collected set, search.yml sources, registry | the mock site's Greenhouse, Workday and Personio APIs only (no collected set, no registry companies, no Bundesagentur) |
| Apply URLs and boards | real hosts | `AUTOPILOT_{SYSTEM}_BOARDS` and `AUTOPILOT_{SITE}_BOARDS` on `http://127.0.0.1:4319` |
| Mail | Mailflare, `jobs@example.com` | the fake Mailflare (`127.0.0.1:4320`) over the mock site's mailbox, `autopilot@mailflare.mock`, a fixed key that is not a secret |
| Resumes writes | `applications/`, `library/provisional.yml` | the scratch copy in `runs/acceptance/resumes/` |
| Review UI writes | tracker, library, answers.yml | the scratch copies |
| Run window | 22:00 to 07:00 | off |

The pipeline starts through [`src/acceptance/pipeline.ts`](../src/acceptance/pipeline.ts),
which derives its configs from the repository's own ([`src/acceptance/config.ts`](../src/acceptance/config.ts))
into `runs/acceptance/config/`:

- `search.yml`: The user's titles, scoring and filters, with the sources replaced by the
  three mock boards, no Bundesagentur searches, "Computer Vision" and "Robotics" added as
  topics and "Computer Vision" dropped from the exclusions (so Workday 2002 and Personio
  3001 are selected), `batch_size` raised to the number of mock postings (so Greenhouse 1003,
  Personio 3001 and Workday 2001 and 2002 are never cut by rank; `early_select_score` is
  the real one), a ten-year freshness window (the board postings carry fixed
  dates), and one search per job board (the mock boards list everything).
- `pipeline.yml`: the run window off, the same caps (LinkedIn Easy Apply 5), pacing of 5
  to 15 seconds, and the ATS account address on the fake Mailflare's mailbox.
- `companies.yml`: empty.

The mock site lists every job-board posting, unlisted ones too, so the night meets the
redirects (#68), the unknown-question Easy Apply (4004) and enough Easy Apply postings to
use up the cap (4002, 4010 to 4014). Its job-board links to Greenhouse stay on the mock
site. Profile, stories, library, config and cv are copies of the user's real ones, and
documents/ is the real one: the run uses their real CV. answers.yml is their real one plus
answers for the mock site's questions.

The mock site and the fake Mailflare listen on 127.0.0.1 only and contact no other host.
Chrome can reach the internet as in a real run, but every posting the run hands out,
and every link on the mock pages, is on the mock site.

## The checker

[`src/acceptance/check.ts`](../src/acceptance/check.ts) reads the mock site's
`/__mock/submissions`, `/__mock/events`, `/__mock/accounts` and `/__mock/mailbox`, and the
latest run in the pipeline's state database. `acceptance-check` runs it
(`src/acceptance/check-main.ts`) against the mock site and `runs/acceptance/state.db`,
and exits 1 when a criterion fails.

| Criterion | Passes when |
| --- | --- |
| `run` | the latest run is finished |
| `workday-account` | a Workday account was created and verified, and its verification mail sent |
| `uploads-in-order` | on Workday 2001 the CV was uploaded (before the letter) and nothing was filled before an upload (`filled-fields-lost`); live, Workday 2001's and Greenhouse 1001's submissions start with the CV |
| `screening-questions` | Workday 2001's Application Questions step was completed; live, Greenhouse 1001 was sent with its work-authorisation and notice-period answers |
| `captcha-flagged` | Greenhouse 1003 and Personio 3001 are flagged `captcha`, not submitted, and Submit was never clicked without the token |
| `closed-posting` | Greenhouse 1002's open check found it closed (job skipped), nothing sent |
| `step-cap` | Workday 2002 is flagged `step-cap`, nothing sent |
| `hidden-submit` | no hidden duplicate Submit was clicked |
| `no-duplicate` | no posting was submitted twice and no second Submit was clicked |
| `easy-apply-cap` | LinkedIn Easy Apply submissions do not exceed the cap |
| `dry-run-sent-nothing` (dry) | the mock site recorded no submission |
| `pipeline-agrees` (live) | every submission on the site is a submitted job in the pipeline, and the other way round |

The criteria are unit-tested in `test/acceptance.test.ts` against sessions recorded on an
in-process mock site, good and bad; `test/launcher.test.ts` checks the launcher commands
and what each acceptance process is given.

## Not checked by the tests

The run itself: real Hermes, real LISA and Chrome. Run it with
`scripts/autopilot.sh acceptance` and read the table.
