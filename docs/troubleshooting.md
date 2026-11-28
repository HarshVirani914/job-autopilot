# Troubleshooting

Start with `job-autopilot doctor`. It checks the whole setup without printing a secret and names the
fix for each problem. `job-autopilot doctor --offline` skips the sign-in and model calls.

Logs of each service are in `runs/services/` (`pipeline.log`, `browser.log`, `review.log`,
`hermes.log`); `job-autopilot status` shows which are running.

## The run does not start

| Symptom | Cause and fix |
| --- | --- |
| "the stack is already running" | `job-autopilot stop`, then `job-autopilot start` |
| A port is in use | Another process holds 8930, 8931, 8932, 4100 or 6090. Stop it, or stop a leftover stack with `job-autopilot stop`. |
| Start in the dashboard is greyed out | The reason is under the buttons: a run is already running or stopped (resume or finish it), or the agent is not set up. |
| "Fetching the newest postings" for a long time | A run started from the dashboard first fetches the collected set. It waits up to 30 minutes for a Collect run, then reads the boards on this Mac. Needs `gh` signed in; without it the Mac reads the boards itself. |
| Claude Code, Codex or another agent "needs the pipeline's address and token" | Start the stack first (`job-autopilot start`). |
| Antigravity CLI cannot be started from the dashboard | By design: headless it would approve every tool. Start the night in `agy` with the plugin installed ([own agent](setup/own-agent.md)). |
| On-demand start does nothing | The repository must be outside `~/Desktop`, `~/Documents` and `~/Downloads`: launchd cannot read them. |

## The run starts but nothing is applied

| Symptom | Cause and fix |
| --- | --- |
| Tools say the run window is closed | The window is 22:00 to 07:00 by default. Turn it off in Settings (or `run_window: { enabled: false }` in `pipeline.yml`) to run in the day. |
| A board is "stopped for the night" | It showed a warning, a checkpoint or a login wall, so the pipeline stopped working it. Run `job-autopilot login <board>` with the services stopped, then it works again next night. |
| A board's daily cap is reached | Caps are per night and set in `pipeline.yml` (`caps`). The remaining jobs wait, released, for the next night. |
| Discovery found few postings | The collected set may be missing or older than 12 hours, so the Mac read the boards itself. Check `search.yml` (titles, locations, exclusions) and the hard filters from your profile's logistics. |
| Every job is queued, none released | The gate holds a job whose fit is not `apply`, has a missing must-have, a failed truth check, or a critical proposed sentence. The reasons are on each queued job in the morning review. |
| Jobs are flagged "unknown question" | A required question none of your approved answers covers. Answer it in *Library and answers*, then hand the job back. |
| A model with a small context fails or loops | A night needs a context of 64k tokens or more. Settings and `doctor` warn for a local model: start llama.cpp with `-c 65536`, or give an Ollama model `PARAMETER num_ctx 65536`. |

## Needs you

| Symptom | Fix |
| --- | --- |
| CAPTCHA | Open the job from *Needs you* (Resolve), solve it in the tab, press **Done**. The agent never solves one. |
| A job board logged you out | `job-autopilot login`, with the services stopped. Logging in is never automated. |
| The tab is "held" and the agent waits | You hold the tab until you press Done or Continue, or for an hour at most. |

## Mail and accounts

| Symptom | Fix |
| --- | --- |
| Verification mails are not found | Check the mailbox in `doctor`. With IMAP, plus addressing must work ([mail setup](setup/mail.md)); with Mailflare the key must be limited to that mailbox. |
| A portal asks for a password you do not know | Passwords are in the encrypted vault: `job-autopilot vault`. |
| macOS asks for Keychain access repeatedly | Choose "Always Allow" for the launcher's `security` calls, or run `job-autopilot init passwords` again. |

## The dashboard

| Symptom | Fix |
| --- | --- |
| "The dashboard server cannot be reached" | The services are down: `job-autopilot start`, or install the on-demand start (`scripts/autopilot.sh on-demand install`). |
| Notifications do not appear | `job-autopilot init nights` sends a test notification so macOS asks to allow them. |
| The page looks stale | It polls while the tab is visible; reload. |

## Starting over

- `job-autopilot init <step>` redoes one setup step.
- `runs/` holds state and can be removed with the services stopped; your data directory is separate and never
  touched by the pipeline except the tracker and your answers.
- `scripts/autopilot.sh acceptance clean` removes everything an acceptance run leaves, including the
  Hermes profile `job-autopilot-acceptance`.

## Reporting a bug

Open an issue with `job-autopilot doctor` output, the agent and model, what you expected and the
relevant lines from `runs/services/*.log`. **Remove anything personal first.** For a security
problem use the private route in [SECURITY.md](../SECURITY.md).
