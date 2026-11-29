# AGENTS.md

Otium: an overnight pipeline that finds about 15 relevant jobs, tailors a CV and
cover letter for each from the user's own approved facts (`src/cv/`), and applies to them one by
one, flagging any job that needs the user (CAPTCHA, login, unknown question) for the morning.
Hermes Agent is the primary harness; everything runs as plain processes on the Mac, started
by `scripts/otium.sh` (no Docker). Everything personal lives in the user data directory (`AUTOPILOT_DATA`,
default `./user`, gitignored; see `docs/adr/0001-standalone-user-data-dir.md`). Never
commit personal data: tests and examples use the fictional user in `examples/user-data`.

## Agent skills

### Issue tracker

Issues and specs live as GitHub issues in HarshVirani914/otium (gh CLI). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `CONTEXT.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Code conventions

Every ticket implementation follows the setup from issue #2:

- TypeScript in strict mode (`tsconfig.json`), run directly by Node 26 type stripping. Use
  only erasable syntax (no `enum`, `namespace` or parameter properties) and import local
  files with their `.ts` extension.
- `npm run typecheck` (`tsc --noEmit`) and the tests must pass; CI runs both on every push
  (`npm run test:ci`, every file in parallel). On the Mac, run only the test files a change
  touches (`node --test test/accounts.test.ts`): each file starts its own pipeline server, so
  the whole suite loads the machine. `npm test` runs it all two files at a time, for when a
  change reaches everywhere.
- Tests use `node --test` and drive a public seam. For the pipeline server that means
  `test/harness.ts`, which starts the real server and calls its tools as an MCP client.
  Assert only on tool results and resulting state. Seed state through the store only when
  no tool can create it yet, and say so in the test.
- Comments: each file starts with a 2 to 5 line header saying what the module is for, what it
  owns and what it does not do. Comments say why (a constraint, a trap, a decision), not what
  the code already says. No issue numbers, dates or history in code comments: write the reason
  itself (keep a reference only when the link is the explanation, such as an ADR or a vendor
  bug). Environment variables and settings go in `docs/reference.md`, not in file headers.
  Exported functions get a one-line summary of behaviour and failure. Use the CONTEXT.md terms.
- When porting code from another project, credit it in the README with its licence.
