# Troubleshooting

Start with `otium doctor`. It checks the whole setup without printing a secret and names the
fix for each problem. `otium doctor --offline` skips the sign-in and model calls.

Logs of each service are in `runs/services/` (`pipeline.log`, `browser.log`, `review.log`,
`hermes.log`); `otium status` shows which are running.

## The run does not start

| Symptom | Cause and fix |
| --- | --- |
| "the stack is already running" | `otium stop`, then `otium start` |
| A port is in use | Another process holds 8930, 8931, 8932, 4100 or 6090. Stop it, or stop a leftover stack with `otium stop`. |
| Start in the dashboard is greyed out | The reason is under the buttons: a run is already running or stopped (resume or finish it), or the agent is not set up. |
| "Fetching the newest postings" for a long time | A run started from the dashboard first fetches the collected set. It waits up to 30 minutes for a Collect run, then reads the boards on this Mac. Needs `gh` signed in; without it the Mac reads the boards itself. |
| Claude Code, Codex or another agent "needs the pipeline's address and token" | Start the stack first (`otium start`). |
| Antigravity CLI cannot be started from the dashboard | By design: headless it would approve every tool. Start the night in `agy` with the plugin installed ([own agent](setup/own-agent.md)). |
| Hermes answers `MCPError` or "a valid bearer token is required" after the token was rotated | Rotating the pipeline token (Settings, Keys and passwords, or `otium secrets rotate pipeline-token`) makes a new one, and the Hermes gateway keeps the one it first read. Restart the stack (`otium stop`, then `otium start`), then the Hermes gateway once. Agents you connected by hand need the new token too: `security find-generic-password -a "$USER" -s otium.pipeline-token -w`. |
| The pipeline token "could not be made in the Keychain" | `otium secrets status` shows whether the Keychain answers. Unlock the login Keychain (Keychain Access) and run `otium start` again. An older `runs/services/pipeline.token` is moved into the Keychain on the first start and removed. |
| On-demand start does nothing | The repository must be outside `~/Desktop`, `~/Documents` and `~/Downloads`: launchd cannot read them. |

## The run starts but nothing is applied

| Symptom | Cause and fix |
| --- | --- |
| A board is "stopped for 24 hours" | It showed a warning, a checkpoint or a login wall, so the pipeline stopped working it. Run `otium login <board>` with the services stopped, then it works again after the 24 hours. |
| A board's daily cap is reached | Caps are over the last 24 hours and set in Settings, Caps and pacing (`pipeline.caps.*`, or `otium settings set pipeline.caps.linkedin.applications 8`). The remaining jobs wait, released, for the next night. |
| Discovery found few postings | The collected set may be missing or older than 12 hours, so the Mac read the boards itself. Check Settings, What to look for (titles, places, exclusions; `otium settings list`) and the hard filters from your profile's logistics. |
| Every job is queued, none released | The gate holds a job whose fit is not `apply`, has a missing must-have, a failed truth check, or a critical proposed sentence. The reasons are on each queued job in the morning review. |
| Jobs are flagged "unknown question" | A required question none of your approved answers covers. Answer it in *Library and answers*, then hand the job back. |
| A model with a small context fails or loops | A night needs a context of 64k tokens or more. Settings and `doctor` warn for a local model: start llama.cpp with `-c 65536`, or give an Ollama model `PARAMETER num_ctx 65536`. |

## Needs you

| Symptom | Fix |
| --- | --- |
| CAPTCHA | Open the job from *Needs you* (Resolve), solve it in the tab, press **Done**. The agent never solves one. |
| A job board logged you out | `otium login`, with the services stopped. Logging in is never automated. |
| The tab is "held" and the agent waits | You hold the tab until you press Done or Continue, or for an hour at most. |

## Mail and accounts

| Symptom | Fix |
| --- | --- |
| Verification mails are not found | Check the mailbox in `doctor`. With IMAP, plus addressing must work ([mail setup](setup/mail.md)); with Mailflare the key must be limited to that mailbox. |
| A portal asks for a password you do not know | Passwords are in the encrypted vault: `otium vault`. |
| macOS asks for Keychain access repeatedly | Choose "Always Allow" for the launcher's `security` calls, or run `otium init passwords` again. |

## The dashboard

| Symptom | Fix |
| --- | --- |
| "The dashboard server cannot be reached" | The services are down: `otium start`, or install the on-demand start (`otium on-demand install`). |
| Notifications do not appear | `otium init nights` sends a test notification so macOS asks to allow them. |
| The page looks stale | It polls while the tab is visible; reload. |

## Starting over

- `otium init <step>` redoes one setup step.
- `runs/` holds state and can be removed with the services stopped; your data directory is separate and never
  touched by the pipeline except the tracker and your answers.
- `scripts/otium.sh acceptance clean` removes everything an acceptance run leaves, including the
  Hermes profile `otium-acceptance`.

## Reporting a bug

Open an issue with `otium doctor` output, the agent and model, what you expected and the
relevant lines from `runs/services/*.log`. **Remove anything personal first.** For a security
problem use the private route in [SECURITY.md](../SECURITY.md).

## Settings

| Symptom | Cause and fix |
| --- | --- |
| A change on the Settings page says "Nothing was saved" | The server refused the whole change and names why next to the setting (for example the four scoring weights must add up to 1). Fix it and save again; nothing was half saved. |
| A saved setting does not seem to apply | A setting marked "needs a restart" (the model endpoint and the mailbox) is read when the services start: `otium stop`, then `otium start`. A run that is running keeps the old value until it ends. Everything else applies from the next call. |
| I edited `search.yml`, `pipeline.yml` or `autopilot.env` and nothing changed | Those files are imported once, at the first start, and not read afterwards. Change the setting in the dashboard or with `otium settings set KEY VALUE`; `otium settings import FILE` reads a file in again, replacing what is set. |
| I want my settings in a file | `otium settings export` writes `search.yml`, `pipeline.yml`, `companies.yml` and `autopilot.env` (no secret) into `./otium-settings`. |
| A setting is back to the default | Reset in the dashboard, or `otium settings reset KEY`. Settings, Changes (or `otium settings history`) lists who changed what and the old value. |
| "Cannot open the settings" | `otium.db` in your user data directory is not writable, or `AUTOPILOT_DATA` points somewhere else than you think (`otium doctor` shows it). The settings are kept in that file next to your tracker. |
