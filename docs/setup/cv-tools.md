# Using only the CV tools

You can tailor and track applications by hand with Otium's CV tools, with no Hermes, no browser, no
vault and no model proxy. The tools build a CV and cover letter from your approved facts and
check them (`otium cv`), and keep a tracker of your applications (`otium tracker`). Your own agent
(Claude Code, Codex, Antigravity, OpenCode) does the judgement steps; you send the application yourself.

## Set it up

```
./otium init cv-tools
```

This asks only for your data folder, your details, your CV and experience (an agent can interview
you), and which agents get the skills. It installs Chromium (for the PDFs) and poppler (for the ATS
check) if they are missing. Nothing is asked about mail, a model, the vault or nights. Run
`otium init` later to add the overnight autopilot; the data folder is the same.

## The commands

| Command | What it does |
| --- | --- |
| `otium cv fit applications/Acme_AIEngineer` | hard filters and must-haves, a proposed verdict (`fit.md`) |
| `otium cv select applications/Acme_AIEngineer` | picks the CV and letter text from your approved library |
| `otium cv check-truth applications/Acme_AIEngineer` | fails on anything your facts do not back |
| `otium cv build applications/Acme_AIEngineer` | `cv.pdf` and `cover-letter.pdf` |
| `otium cv ats-check applications/Acme_AIEngineer` | reads the PDFs back as an applicant tracking system would |
| `otium tracker list`, `add`, `set`, `note`, `archive`, `clean` | your applications and their status |
| `otium cv provisional list`, `approve`, `reject` | library sentences an agent proposed |

The application folder is relative to your data folder. The commands work from any folder.

## The skills

`otium skills install [claude|agents] [--project DIR]` copies three skills into the folder your agent
reads, and `otium skills remove` takes them out again:

- `otium-apply`: the steps from a posting to a built CV and letter, with the two hard stops where the agent waits for you.
- `otium-tracker`: "mark Acme as Rejected", "what is open".
- `otium-sync-profile`: change a fact and rebuild the open applications.

`claude` is Claude Code (`~/.claude/skills`); `agents` is `~/.agents/skills`, read by Codex,
Antigravity, OpenCode and other agents that follow the Agent Skills standard. They are separate from the
`apply` and `otium-run` skills that drive the overnight pipeline, so both sets can be installed.

Then open your agent and say: "Apply to this job: <link or text>".
