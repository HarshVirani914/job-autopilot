# AGENTS.md

Job Autopilot: an overnight pipeline that finds about 15 relevant jobs, tailors a CV and
cover letter for each with the existing `Resumes/cv/` scripts, and applies to them one by
one, flagging any job that needs Harsh (CAPTCHA, login, unknown question) for the morning.
Hermes Agent is the primary harness; everything the agents can touch runs inside Docker.

## Agent skills

### Issue tracker

Issues and specs live as GitHub issues in HarshVirani914/job-autopilot (gh CLI). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five-role vocabulary (needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `CONTEXT.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.
