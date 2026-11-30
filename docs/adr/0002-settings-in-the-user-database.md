# Settings live in the user database, not in files

Settings were spread over `search.yml`, `pipeline.yml`, `companies.yml` and `autopilot.env`,
edited by hand or by a wizard that rewrote a file in place. The dashboard could change some of
them by patching YAML and re-reading it, so every setting had two writers and a comment-preserving
file edit to get wrong, and a setting added to the code was invisible to the dashboard until
someone wrote its form by hand.

We keep every setting in one settings store, in `otium.db` of the user data directory, the
database the tracker already uses. It is managed from the dashboard, the CLI (`otium settings`)
and, read-only, the agent tools. Files stay only as an import source at the first start and an
export (`otium settings export`) for sharing or backup.

## Decisions

- **`otium.db`, not the pipeline's state database.** The state database holds a run's progress
  and is reset between runs and copied away by the acceptance run; the user's choices must
  outlive that and travel with the data directory (a backup of the directory backs up the
  settings). The tracker already opens `otium.db` from several processes in WAL mode, so the
  review UI, the pipeline server, the CLI and the launcher can all read it.
- **One module.** `src/settings/store.ts` is the only reader and writer. A definition per setting
  (`definitions.ts`) holds its key, kind, default, topic and whether a change needs a restart; the
  dashboard builds its form from the same list, so a new setting needs no page.
- **Same validation as the loaders.** The store keeps a value per setting, but an edit is checked by
  building the document the loader reads (`search`, `pipeline`, `companies`) and running the
  loader's own zod schema over it. A save that adds a problem is refused whole, naming it; a
  problem that was already there (a fresh store with no titles) does not block an unrelated change.
  Loaders accept a settings reader or a YAML path, so tests and the acceptance stack still seed
  settings from YAML fixtures.
- **Only changes are stored.** A row exists for a setting that was set; the rest take the default in
  the definitions, so a new release's default reaches everyone who never chose a value, and reset
  is deleting the row.
- **A change history.** Each change keeps the old and new value, when and by whom
  (`dashboard`, `cli`, `import`), so the dashboard can show what changed.
- **Settings that are environment variables** (`AUTOPILOT_AGENT`, the model and mailbox ones) are
  settings of an `env` document; the launcher asks the CLI for them and exports them to the services
  (`otium settings env`), and an environment variable already set still wins there. `AUTOPILOT_DATA`
  and the other paths cannot be in the database they locate and stay in `autopilot.env` or the
  environment.
- **Secrets are not settings.** They stay in the Keychain behind a write-only module and are never
  shown back (step 5 of the same change).
- **Agents read, never write.** The pipeline server offers a read-only view; an agent may not
  change its own caps, pacing, model or secrets.

## Considered options

- A separate `settings.db`: rejected; a second file to back up, with nothing gained over two tables
  in the file that already travels with the data.
- A JSON document per file instead of a row per setting: rejected; no per-setting history, no
  reset to default, and every save rewrites everything.
- Keeping YAML as the source and generating forms from it: rejected by the user, who wants nothing
  edited by hand.
