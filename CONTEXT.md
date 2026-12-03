# Otium

An overnight pipeline that finds relevant job postings, tailors a CV and cover letter for
each from the user's approved text, applies to them one by one, and leaves what needs the
user for a morning review.

## People and data

**User**:
The one person whose job search the pipeline runs; every fact it writes comes from them.
_Avoid_: Harsh (in generic code and copy), candidate, owner

**User data directory**:
The folder holding everything personal: profile, stories, library, selection config,
applications and tracker. Never part of the repository.
_Avoid_: Resumes repo, resumes dir, home

**Profile**:
The user's facts: identity, contact, logistics (where and when they can work) and
application details (address, salutation, salary) for forms.
_Avoid_: personal data, settings

**Settings**:
Everything the user may change about how Otium works (titles, places, caps, pacing, notifications,
the model, the mailbox, the agent), kept in Otium's own settings store in the user data directory
and changed in the dashboard or with `otium settings`. A value is checked before it is saved. Never
a secret, and read-only for agents.
_Avoid_: config, configuration, config file

**Secret**:
A key or password in the macOS Keychain (the model key, the mailbox password, the vault key, the
pipeline token). Written, never read back, by the dashboard and the CLI: shown only as stored or missing.
_Avoid_: credential, token (for the pipeline token alone)

**Story card**:
A structured record of one project, job or course of study, the source every claim
about it must trace back to.
_Avoid_: project summary

**Fact version**:
One approved text of the profile or of a story card, as the new core keeps it. Only the user
approves one; none is edited or removed, and tailoring reads the newest.
_Avoid_: revision, draft

**Plugin**:
What a harness needs to work a run: the skills and the address of the service and of the
browser. It holds no secret and chooses no model.
_Avoid_: package, extension

**Upload rule**:
Which document goes with an application, under which file name the employer sees, and for
which jobs. A rule names an uploaded document or a file built for the job.
_Avoid_: mapping, attachment config

**Library**:
The approved sentences (bullets, summaries, letter blocks) a CV or letter may be built
from, each in English and German.
_Avoid_: snippets, content bank

**Provisional item**:
A library sentence proposed for one application only, used for it at once and approved or
rejected by the user later.

**Ledger**:
The one record of every job the user has been in touch with, from any run, any source or by
hand, with its stage or status. Every step asks it before spending effort, so no role is worked
on twice.
_Avoid_: history, run history (as a separate store)

**Tracker**:
The user's view of the ledger: every application, its status after applying (replied,
interview, offer, rejected, ghosted), contacts, notes and follow-ups.
_Avoid_: spreadsheet, log

**Event**:
An appended, never edited record of one change to a job, a run or a setting: who made it (the
dashboard, the CLI or which agent), what changed and why.
_Avoid_: log line, audit entry

## A run

**Run**:
One pass of the pipeline through its phases, from discovery to reporting.

**Posting**:
A job advertisement as a board publishes it.

**Job**:
A posting taken into a run, with its state in that run.
_Avoid_: vacancy, listing

**Source**:
Where postings come from: a portal, the Agentur für Arbeit job search, a company board or a
board the user added.
_Avoid_: feed, provider

**Portal**:
A job site read in the user's logged-in browser at human pace: LinkedIn, XING, StepStone, Indeed.
_Avoid_: job board (for these four)

**Source share**:
The part of a run's batch one source may fill with its best fresh jobs; unfilled slots go to the
best jobs overall.

**Country preset**:
The default sources and source shares for one country, which the user may change.

**Stage**:
One step a job passes through: sourced, scored, selected, checked open, tailored, gated, staged,
applying, applied. A job resumes at the stage where it stopped.
_Avoid_: phase (for a job), step

**Skip**:
The user passing on a job, for good.

**Drop**:
Ending a job for a stated reason, such as a closed posting or an application already made.

**Retry**:
Sending a retrying job on from the stage where it stopped.

**Export**:
The ledger, the events and the tracker written to a folder of the user's as plain files.

**Cause**:
Something outside a job that its stage failed for, such as a missing documents config; every job
waiting for it goes on once it is fixed.

**Pause**:
A running run handing out no work because the model is unreachable.
_Avoid_: stop (only the user stops a run)

**Hand back**:
Giving a job that needs you back to the pipeline after the user did their part, to go on from the
stage where it stopped.

**Gate**:
The rules a tailored job passes before it may be applied to without asking; a job that fails
them waits for the user.

**Staging**:
Putting one application's uploads into the job's upload folder, the only files the browser
receives.

**Approval**:
The user's yes to a job the pipeline may not take further without it: one the gate held, or one
about to be submitted in a case they chose to be asked about.

**Open check**:
Confirming that a posting still takes applications before the run spends effort on it.

**Carry-over**:
The jobs a run left unfinished joining the next run's batch at the stage where they stopped.

**Dealbreaker**:
A condition the user sets (work permit, place, language level, enrolment, hours) that rejects a
job outright. Nothing else may reject a job on its own.

**Match score**:
How well a job fits the user, from 0 to 100%, with must-haves weighted most.
_Avoid_: fit score, rating

**Band**:
A range of match scores with one outcome: apply without asking, ask the user, or skip.

**Gap tolerance**:
How many must-haves a job may miss and still count as a match.

**Preflight**:
The checks a run passes before it tailors anything: everything later stages need must exist.

**Board**:
A source of postings: an applicant tracking system tenant or a job search.

**Application folder**:
The per-job folder in the user data directory holding the posting, fit, selection and
the built CV and letter.

**Tailoring**:
Writing a job's application folder: fit check, selection, truth check, build, ATS check.
_Avoid_: drafting (the job state is `drafting`; the activity is tailoring)

**Command**:
One action on a run, a job, a source or a setting, the same whether the dashboard, the CLI or an
agent gives it.

**Task**:
Work on one job that needs an agent, created by the pipeline and held by one worker at a time.

**Lease**:
The time a worker holds a task without a word before the task goes back to the queue.

**Worker**:
An agent doing one task the pipeline hands it: follow a job to its form, tailor a job, fill a form.
_Avoid_: controller, orchestrator (the pipeline orchestrates)

**Harness**:
The agent program a worker runs in: Claude Code, Codex, OpenCode, Hermes.

**Plugin**:
What connects a harness to Otium: the skills and the settings that reach the Otium service.

**Otium service**:
The always-on processes on the Mac: the pipeline, the dashboard and the browser.

**Gate**:
The overnight rule that releases a drafted job for unattended applying or queues it for
the user.

**Released**:
A drafted job the gate lets the agent apply to unattended.

**Queued**:
A drafted job held for the user's one-click approval.

**Needs you**:
A job paused on something only the user can do: a CAPTCHA, a login, an unbacked question.
_Avoid_: blocked, flagged (a flag is the reason, not the state)

**Runbook**:
The per-system instructions for applying through one applicant tracking system.

**Answer bank**:
The user's approved answers to screening questions.

**Vault**:
The encrypted store of portal passwords the agent may type but never read.
