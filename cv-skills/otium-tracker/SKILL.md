---
name: otium-tracker
description: Manages the application tracker of the otium user data directory - list applications, change a status ("mark Acme as Rejected"), add notes, archive or delete rejected applications. Use when the user reports an application outcome, asks what is open, or wants to clean up old applications.
---

# Tracker

All changes go through `otium tracker`; the tracker lives in `otium.db` in the user data
directory. Never edit the database by hand. `otium` works from any folder.

| Want | Command |
|---|---|
| See open applications | `otium tracker list` (`--status Applied`, `--all` includes archived) |
| Add one | `otium tracker add --company "…" --role "…" --folder applications/{app}` |
| Change a status | `otium tracker set <query> <Status>` |
| Add a note | `otium tracker note <query> "text"` |
| Archive one | `otium tracker archive <query>` |
| Clean up rejected | `otium tracker clean` (dry run), then `otium tracker clean --yes` |

- `<query>` is the folder name (`Acme_AIEngineer`) or part of "company role". When it matches
  several rows the command lists them; rerun with the folder name.
- Statuses: Evaluated, Skipped, Drafting, Queued, NeedsYou, Submitted, Applied, Interviewing,
  Offer, Rejected, Withdrawn. Queued, NeedsYou and Submitted are set by Otium's overnight
  pipeline; by hand the user moves a row through Drafting, Applied and the outcomes.
- **Archive** moves the folder to `applications/_archive/` and keeps the row (history stays).
  `clean --status Rejected,Withdrawn` covers several statuses.
- **Delete** (`clean --delete --yes`) removes rows and folders permanently. Show the user the
  dry-run list and get an explicit yes before running it.
- New rows are added by the `otium-apply` skill (Step 3).
