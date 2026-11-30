# Moving to the settings store

Before this change Otium read `search.yml`, `pipeline.yml`, `companies.yml` and `autopilot.env`, and the
dashboard patched some of them in place. Now every setting is kept by Otium itself, in the `otium.db` in your user
data directory (the file your tracker is in), and you change it in the dashboard or with `otium settings`. The
reason is [ADR 0002](adr/0002-settings-in-the-user-database.md); the settings are listed in the
[reference](reference.md#settings).

## What happens on its own

1. Update (`otium update`) and restart (`otium stop`, then `otium start`). The first time anything opens the
   store (the launcher, the pipeline server, the dashboard, or any `otium` command) it imports, once:
   - `search.yml` (`AUTOPILOT_SEARCH`, else the one in the repository),
   - `pipeline.yml` of your data directory (`AUTOPILOT_PIPELINE`),
   - `companies.yml` (`AUTOPILOT_COMPANIES`), and
   - `autopilot.env`: the model, mailbox and agent values (`AUTOPILOT_MODEL_*` and the older `AUTOPILOT_LISA_*`
     names, `AUTOPILOT_MAIL`, `AUTOPILOT_IMAP_*`, `MAILFLARE_MCP_URL`, `AUTOPILOT_AGENT*`).
2. The files are not deleted or changed. After the import they are not read for settings: edit a setting in the
   dashboard (Settings) or with `otium settings set KEY VALUE`. Settings, Changes shows what the import set.
3. A value in a file that the pipeline would refuse is reported by `otium settings import` and left out;
   everything else is imported. A key that is no setting (an older `run_window`, `AUTOPILOT_DATA`) is
   listed and left out.
4. `AUTOPILOT_DATA` and the other folders stay in `autopilot.env`: the store is found through them.
5. The pipeline token moves from `runs/services/pipeline.token` into the Keychain (`otium.pipeline-token`) with the
   same value, and the file is removed. The Hermes gateway keeps working without a restart. If you
   connected an agent by hand, it keeps its token too.

## What you may want to do

- **Check what was imported:** `otium settings list`, or Settings in the dashboard. A `*` marks what the import
  or you set; the rest are defaults.
- **Keep a copy of your settings as files:** `otium settings export` writes `search.yml`, `pipeline.yml`,
  `companies.yml` and `autopilot.env` (no secret) into `./otium-settings`, and `otium settings import FILE`
  reads one back, replacing what is set.
- **Share a search with someone:** send them the exported `search.yml`; they run `otium settings import search.yml`.
- **Scripts that edited the files:** use `otium settings set KEY VALUE` (checked like the dashboard) instead. A
  running stack reads every setting but the model endpoint and the mailbox on the next call; those two
  need `otium stop`, then `otium start`.
- **The acceptance run and the tests** still start from YAML fixtures: they are imported at the first start of
  their own, empty data directory.
- **Collection** (the scheduled GitHub run that reads the public boards) still reads the repository's
  `search.yml` and `companies.yml`: those are the collection's own configuration, not yours.

## Going back

Nothing in the files changed, so an older Otium reads them as it did. Settings you changed after the import
are only in the store: `otium settings export` before you go back, and copy the files where the older version
reads them. The pipeline token is the one thing that moved: put it back with
`security find-generic-password -a "$USER" -s otium.pipeline-token -w > runs/services/pipeline.token` (the older
launcher reads that file) and `chmod 600` it.
