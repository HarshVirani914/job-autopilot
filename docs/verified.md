# Verified agents and models

An agent and model are **verified** when the full live acceptance run
([`docs/acceptance.md`](acceptance.md)) passed with them: the night and the user's morning, every
criterion. The maintainers run it before each release; the passes are in
[`verified.json`](../verified.json), which `otium doctor` and `init` read for their
"Verified" line, so the badge costs a user nothing.

Nothing is blocked by it. A combination that is not listed works as far as anyone knows; the
doctor says in one line that nobody has proven it, and `otium acceptance` is how to.

`verified.json`:

```json
{ "verified": [ { "agent": "hermes", "agentVersion": "0.23.1", "model": "lisa-pro", "effort": null,
                  "commit": "abc1234", "date": "2026-11-30", "durationSeconds": 1500 } ] }
```

An entry is added by `scripts/otium.sh acceptance verify <result.json>` from a passed full live run's
result (kept in `runs/acceptance-results/`); the command refuses a dry, failed or night-only result.
Hermes with the model `lisa-pro` (the author's university endpoint) passed on 2026-11-27. Claude Code with Sonnet passed on 2026-11-28: the night and every
morning criterion passed; the first morning check raced the agent closing its apply-only run (a harness bug, fixed in #121)
and the final state was re-checked and passed, so its recorded duration is longer than one clean run. Codex, Antigravity CLI, OpenCode and a
local model are not verified yet: run `acceptance --live --agent <agent>` for each before a release.
