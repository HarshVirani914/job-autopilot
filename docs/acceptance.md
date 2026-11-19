# Acceptance run (issue #73)

Real Hermes on real LISA inside the Docker stack, applying against the mock application
site ([`docs/mock-site.md`](mock-site.md)) instead of real postings, then a checker that
says pass or fail per criterion. It is the first step of the staged rollout (#30).

```bash
scripts/autopilot.sh acceptance            # dry run: stops at every Submit
scripts/autopilot.sh acceptance --live     # live: submits, to the mock site only
scripts/autopilot.sh acceptance-check      # the table again, while the stack is up
scripts/autopilot.sh acceptance-down       # stop the acceptance stack, delete its volumes
```

`acceptance` needs what `up` needs (Docker, the Resumes repository, the apply skill, the
Keychain secrets for LISA, the vault, the gateway and noVNC; not Mailflare's) and Node
nowhere on the Mac. It:

1. Takes down any earlier acceptance stack with its volumes (project
   `job-autopilot-acceptance` only; the real stack, project `job-autopilot`, and its
   volumes are never named).
2. Makes scratch copies under `runs/acceptance/`: `applications/` with the real
   `tracker.yml` and `TRACKER.md` (no application folders), and `library/provisional.yml`.
   Tailoring and the tracker script write there; the real Resumes files are mounted
   read-only or not at all.
3. Builds and starts `compose.yaml` with [`compose.acceptance.yaml`](../compose.acceptance.yaml)
   on the gateway port 9129, noVNC 6081 and review 6091 (`ACCEPTANCE_GATEWAY_PORT`,
   `ACCEPTANCE_NOVNC_PORT`, `ACCEPTANCE_REVIEW_PORT`), so it can run next to the real
   stack.
4. Sends Hermes one message through its CLI in the agent container
   (`hermes -p job-autopilot chat -Q -s job-autopilot-run -q "Start a dry run now. ..."`;
   with `--live`, "Start a live run now ..."), which runs the whole night with the
   `job-autopilot-run` skill and returns when it is done. Its answer is saved to
   `runs/acceptance/hermes-{time}.log`. The Mac is kept awake meanwhile.
5. Runs `acceptance-check`.

Watch it in noVNC (`http://127.0.0.1:6081/vnc.html`, the usual VNC password) and the
review UI (`http://127.0.0.1:6091/`).

## What the acceptance stack changes

| | Real stack | Acceptance stack |
| --- | --- | --- |
| Project and volumes | `job-autopilot_*` | `job-autopilot-acceptance_*`, fresh each run |
| Agent network | 10.252.52.0/28, pipeline 10.252.52.2 | 10.252.53.0/28, pipeline 10.252.53.2 |
| Discovery | collected set, search.yml sources, registry | the mock site's Greenhouse, Workday and Personio APIs only (no collected set, no registry companies, no Bundesagentur) |
| Apply URLs and boards | real hosts | `AUTOPILOT_{SYSTEM}_BOARDS` and `AUTOPILOT_{SITE}_BOARDS` on `http://mock-site:8080` |
| Mail | Mailflare, `jobs@harshvirani.dev` | the fake Mailflare (`mailflare:4320`) over the mock site's mailbox, `autopilot@mailflare.mock`, a fixed key that is not a secret |
| Resumes writes | `applications/`, `library/provisional.yml` | scratch copies in `runs/acceptance/` |
| Review UI writes | tracker, library, answers.yml | scratch tracker; library and answers.yml read-only |
| Run window | 22:00 to 07:00 | off |

The pipeline starts through [`src/acceptance/pipeline.ts`](../src/acceptance/pipeline.ts),
which derives its configs from the image's own ([`src/acceptance/config.ts`](../src/acceptance/config.ts))
into `/data/state/acceptance/`:

- `search.yml`: Harsh's titles, scoring and filters, with the sources replaced by the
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
site. Profile, stories, library, config, cv, documents and answers.yml are Harsh's real
ones, read-only: the run uses his real CV and answers.

Egress stays as in the real stack: the pipeline reaches LISA through squid only, and the
mock site and the fake Mailflare directly on internal networks (`NO_PROXY`). The mock
site and the fake Mailflare have no way out. The browser keeps its internet network as in
the real stack, but every posting the run hands out, and every link on the mock pages,
is on the mock site.

## The checker

[`src/acceptance/check.ts`](../src/acceptance/check.ts) reads the mock site's
`/__mock/submissions`, `/__mock/events`, `/__mock/accounts` and `/__mock/mailbox`, and the
latest run in the pipeline's state database. `acceptance-check` runs it in the acceptance
stack's review container (`src/acceptance/check-main.ts`), which reaches the mock site and
mounts the state volume, and exits 1 when a criterion fails.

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
in-process mock site, good and bad; `test/docker-stack.test.ts` checks the override with
`docker compose config`, and `test/launcher.test.ts` the launcher commands.

## Not checked by the tests

The run itself: real Hermes, real LISA and Chrome in the stack. Run it with
`scripts/autopilot.sh acceptance` and read the table.
