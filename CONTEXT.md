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

**Library**:
The approved sentences (bullets, summaries, letter blocks) a CV or letter may be built
from, each in English and German.
_Avoid_: snippets, content bank

**Provisional item**:
A library sentence proposed for one application only, used for it at once and approved or
rejected by the user later.

**Tracker**:
The user's list of every application and its status, kept in the user data directory
(`otium.db`) and changed only through the tracker module and its commands.
_Avoid_: spreadsheet, log

## A run

**Run**:
One pass of the pipeline through its phases, from discovery to reporting.

**Posting**:
A job advertisement as a board publishes it.

**Job**:
A posting taken into a run, with its state in that run.
_Avoid_: vacancy, listing

**Board**:
A source of postings: an applicant tracking system tenant or a job search.

**Application folder**:
The per-job folder in the user data directory holding the posting, fit, selection and
the built CV and letter.

**Tailoring**:
Writing a job's application folder: fit check, selection, truth check, build, ATS check.
_Avoid_: drafting (the job state is `drafting`; the activity is tailoring)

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
