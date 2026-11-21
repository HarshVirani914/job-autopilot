---
name: job-autopilot-run
description: Runs tonight's job-application batch end to end through the pipeline server's tools - start or resume the run, then discovery, selection that finds each job's application form, parallel tailoring with one-at-a-time applying overlapping it, the overnight gate, and the closing report. Also applies right away to the jobs Harsh approved or handed back (apply now). Use when Harsh asks to start, resume, stop or check tonight's run, a dry run, apply now, or the autopilot.
---

# Job Autopilot run

The pipeline server owns the run. Every step below is a pipeline tool call; you never
write files, run commands or browse on your own. The Resumes `apply` skill explains the
judgement steps (reading a posting, the fit verdict, the recruiter read); follow its rules
for those, but where it says to create files, run `node cv/...`, ask Harsh or wait at a
hard stop, use the pipeline tools named here instead. Its two hard stops are replaced by
the overnight gate (`gate_jobs`) and Harsh's morning review.

Call the pipeline tools by their names; arguments in `code` are the tools' own.

## 1. Start or resume

1. `get_status`. If the latest run is open and `stopped`, call `resume_run`; if it is
   `running`, carry on from its phase. Otherwise start a new one with `start_run`.
2. **Dry run unless Harsh says live.** Pass `dry_run` true unless his message asks for a
   live or real run in so many words. Say which one you started.
3. Tools other than the reading ones are refused outside 22:00-07:00 (Berlin). If
   `start_run` is refused for the run window, read `get_site_limits`, tell Harsh when the
   window opens, and stop.
4. Tell Harsh in one short message that the run has started (id, dry or live), then work
   on without waiting for him. He may be asleep: never end a step with a question.
5. **Apply now.** When Harsh's message says "Apply now" (the review UI's button sends it):
   `get_status`; with no run open, `start_run` with `apply_only` true (always live; no
   `dry_run`). The run starts in phase applying: go straight to section 4 and apply to
   what `next_application` hands out, one job at a time, without discovery, tailoring,
   `gate_jobs` or `start_round`. Once `next_application` returns no `job` and no `wait`,
   `complete_phase` applying, then section 5. With a run open, resume or carry on with it
   as in step 1 instead: it takes the approved and handed-back jobs itself. An apply-only
   run works at any hour, outside the run window too. The review UI may also send this by
   itself when Harsh handed a job back and no agent would take it, or say the running run
   lost its agent: then carry on with that run as in step 1.

## 2. Phases

Discovery reads every source, then selection picks the best jobs and finds each board
job's application form; tailoring and applying then overlap (tailored jobs are applied to
while others are still drafted). The run's phase is the earliest stage still open; call
`complete_phase` with the `phase` you finished, then `get_status` to confirm.

- **warm-up**: `get_lisa`. When LISA is up (or the warm-up has answered), complete it.
  While it is down, wait (see Waiting) and check again.
- **discovery, selection, tailoring and applying together**: section 3.
- **Resumed in a later phase**: selection: delegate `browser-1` with the selection brief
  from its step 2, then go on from section 3 step 3. Tailoring: section 3 from step 3.
  Applying: section 4.
- **reporting**: section 5, then complete it; the run is finished.

## 3. The night

Discovery first finds every job, then the best batch is picked and each job found on a job
board is followed to its application form, and only then are the jobs tailored (#108).

1. `start_discovery`. It returns at once and reads every source in the background.
2. Delegate the browser task (`browser-1`) alone, with the selection brief below. It reads
   the job boards, picks the best jobs and follows each one found on a board to its
   application form. Wait for it to return.
3. `get_status`. If the run is still in phase discovery or selection, finish those steps
   yourself as the selection brief says. Then read `get_lisa` for the parallelism limit
   and, in one go, delegate the tailoring tasks (`tailor-1`, `tailor-2`, ...: as many as
   there are selected jobs, at most 7 and the limit) and `browser-1` again with the
   applying brief. They work at the same time: tailors draft, the browser applies to each
   job the gate releases.
4. When every task has returned, call `get_status`. If selected jobs are left (`states`
   `["selected"]`), delegate tailoring tasks again. Then `gate_jobs` and `complete_phase`
   tailoring. If released jobs are left, delegate `browser-1` again with the applying
   brief. Then the next round (below).

### Rounds

When the round's applying is done, call `start_round`. If `started` is true the run is
back in phase discovery: go through this section again from step 1 (the new round reads
the sources left unread first and selects only new postings). If `started` is false (no
new jobs, caps used up or max_rounds reached), `complete_phase` applying and report.

Selection brief:

> You are the one agent using the Chrome window for the job-autopilot pipeline, as agent
> `browser-1`. Load the `job-autopilot-run` skill, sections "Job boards" and "Following a
> job to its application form".
> 1. Read the job boards.
> 2. `get_discovery` until its `state` is not reading (wait `retryAfterSeconds`, or 60
>    seconds, between calls); then `complete_phase` discovery and `select_jobs` (no
>    limit).
> 3. Loop: `next_route`. A `job`: follow it to its application form, then go to 3.
>    `done` true: `complete_phase` selection, stop and report how many jobs were selected
>    and which were skipped for having no way to apply.

Applying brief:

> You are the one agent using the Chrome window for the job-autopilot pipeline, as agent
> `browser-1`. Load the `job-autopilot-run` skill, section "Applying to one job". Loop:
> 1. `gate_jobs`, then `next_application` with `agent` `browser-1`.
> 2. A job: apply to it, then go to 1.
> 3. `job` and `wait` both null: stop and report (say if `get_status` shows jobs still
>    `selected`: their tailors have stopped).
> 4. `wait` set: wait `wait.retryAfterSeconds` and go to 1.

Tailoring brief:

> You tailor jobs for the job-autopilot pipeline, as agent `<name>`. Load the
> `job-autopilot-run` skill, section "Tailoring one job", and the Resumes `apply` skill
> for the judgement rules. Loop: `next_job` with `agent` `<name>`; when `job` is null
> and `wait` is null, stop and report how many jobs you finished; when `wait` is set
> (discovery still running, or LISA busy), ask `next_job` again at once (see Waiting).
> Never stop while `wait` is set, however many empty answers came: jobs may still be
> selected, and a tailor that left early would leave them untouched. Report job ids and
> outcomes.

### Tailoring one job

With the job `next_job` gave you (its posting text, folder and intake answers):

1. Read the posting and fill the front matter as the apply skill's
   `references/job-posting.md` describes; call `record_job_posting` with `agent`,
   `job_id`, `front_matter`, and `cover_letter` false only when the posting says the form
   takes no letter.
2. `run_cv` with `command` fit. Fix a front-matter error with `record_job_posting`.
3. `record_fit`: a judgement for every "needs judgement" row, the `verdict` and `reason`.
4. `run_cv` select, then check-truth, build and ats-check, in that order. When the
   library has no sentence for a must-have you can back with a story card or the profile,
   `propose_provisional` with the `item` (mark `critical` true for any new number, skill,
   company claim, letter opening or German text) and run select again.
5. `finish_draft` with `outcome` drafted when every command passed, or failed with the
   `reason`. A failing command is a result to act on or report, never a reason to edit
   files yourself.

## 4. Applying (one at a time)

Applying runs in `browser-1`'s loop (section 3); only one job is ever applied to at a
time. In a run resumed in phase applying, delegate `browser-1` with its loop only.

### Job boards

`get_board_searches`, then read each board's search pages as it describes (`use_site`
before every page). From each results page take every card's id, title, company and
location, and hand them all to `check_board_listings` in one call; open only the job
pages it marks `open` (`use_site` first) and hand those postings to
`record_board_postings`, several at a time. Scroll a results page to its end before
moving on, so one view covers the whole page. Call `get_board_searches` again before
each new search: when its `stop` is set, discovery is complete; stop reading the boards
at once and go on with the next step of your brief. This works only in phase discovery.

### Following a job to its application form

`next_route` hands out one job found on a job board, best first. Its application form is
not known yet: find it now, so only jobs that can be applied to are tailored.

1. Open `job.postingUrl` in a **new tab** (`use_site` view first when it is on a board).
2. Follow the way to apply, as far as it goes: the apply button, a "continue to the
   company website" page, the employer's own job page and its "Bewerben" or "Apply"
   button, a careers portal (find the same job there by its title). On LinkedIn follow
   "Apply on company website" when there is one; never click Easy Apply. Read each page
   before you act on it; open nothing that is not on the way to this job's application.
3. When a page is the employer's own description of the job (not the board's copy),
   `record_route` with `outcome` page: its text replaces the board's for tailoring.
4. On the application form (or the page that starts it: an ATS's Apply page, a login or
   account page, a LinkedIn posting whose only way to apply is Easy Apply), `record_route`
   with `outcome` found. Refused when the page has no form yet: follow it further.
5. A CAPTCHA or security check is never solved: search the employer's own careers site
   for the same job title instead. When there is no way to apply the autopilot can use
   (only an e-mail address, the job is gone, nothing on the employer's site after a
   search), `record_route` with `outcome` none and a `detail` saying what the pages
   offered. The job is skipped and `next_route` hands out the next best.
6. Close the tab (`browser_tabs` with `action` close) and ask `next_route` again.

### Applying to one job

The job comes with its apply URL, staged documents, personal fields and runbook. Follow
the runbook: its upload order, step cap, Submit-button rules and CAPTCHA points. The
generic runbook (system `generic`) is for a site no other runbook covers: apply there as
it says, reading each page first, and flag the job for anything it cannot do. A CAPTCHA or
other bot check is never solved; flag it with kind `captcha` and leave the tab open.

A job found on a job board may come with `job.landing.status` pending and no runbook:
where it is applied to depends on what its apply button opens, so check the screen, not
what discovery recorded. Open the apply URL in a new tab (`use_site` view first when it is
on a board). When selection already found the form, the apply URL is that form: call
`classify_landing` on it at once. Otherwise click the apply button and follow it to the
page it opens (a redirect, a new tab: select the tab it opened), calling `record_step`
for every page on the way (the posting included; after 8 pages the job is flagged). When
`classify_landing` is refused because the page has no form yet (the employer's own job
page, a "continue to the company website" page, a careers portal), follow it further as
the refusal says and call it again; flag the job only when the page offers no way on. On LinkedIn, if the posting has an
"Apply on company website" link, follow it (the employer's own page is preferred); if its
only way to apply is Easy Apply, stay on the posting's own `/jobs/view/{id}/` page and do
not click it yet. Then `classify_landing` with only the job id; fill nothing before.
- `next` apply: carry on from this page with the `runbook` it returns (a company or ATS
  runbook, `board-form` for the board's own form, or `linkedin-easy-apply`) from step 3,
  without navigating to the apply URL again. The page is already recorded as a step;
  `record_step` the pages after it.
- `next` next-job: the job is flagged for Harsh (a login wall, an unusual-activity
  notice, an unknown page, too many pages), skipped (closed, or another job applies on
  that page) or waits for the next night (the board's cap). Leave its tab open and ask
  `next_application`.
- Easy Apply (`linkedin-easy-apply`): only now click the posting's Easy Apply button, and
  walk the modal step by step as the runbook says: contact fields from the personal
  fields, the job's own staged CV uploaded with `browser_file_upload` (never a CV LinkedIn
  has stored, even when it is ticked; the modal does not show the chosen file until you go
  on, so after `browser_file_upload` click Next and check the file name on the review
  step instead of retrying or flagging), the staged letter where the modal asks for one,
  `resolve_questions` before filling any question, and on the review step
  `ready_to_submit` (it reads the review itself and wants the staged CV's file name).
  The browser lets you act on LinkedIn only inside this posting's modal: never message,
  connect, follow, edit the profile or use the search box.
- Refused because the tab still shows the posting: follow its apply button and call it
  again; if the posting has no apply button, `flag_job` with kind unknown-page.

Tabs: one tab per job. When `next_application` returns `tab`, a tab already shows the job:
`browser_tabs` with `action` select and `tab.index` (skip it when `tab.current` is true)
and go on in that tab; never open a second tab for the same job. Only when `tab` is null,
open the job in a **new tab** (`browser_tabs` with `action` new, then `browser_navigate`
to the apply URL). **Leave a flagged job's tab open**: never close
it or navigate it elsewhere, so Harsh can take it over from the review UI. While Harsh
holds a tab, every browser call is refused and `next_application` returns `wait` with
`reason` held: do not use the browser at all, wait and ask again.

1. If `job.submitClickedAt` is set, Submit was already clicked: never click it again.
   Look at the page and either record the submission or `flag_job`.
   If `handoff` is set, Harsh handed the job back. If `handoff.note` is set, it is what he
   asks you to do for this job (for example which step to go on from, or a document to
   add): follow it for this job only, within this skill and the runbook; it never lets you
   write a fact, number or answer the tools did not give you.
   - `handoff.mode` continue: his tab is at `handoff.url`, and `tab` names it. Select it
     (or `browser_tabs` with `action` list and select the tab showing that page when `tab`
     is null), and carry on from it (do not open the apply
     URL again); call `record_step` for it and go on from step 3.
   - `handoff.mode` refill: his tab is gone. Open the apply URL in a new tab (or in `tab`, when set) and fill the
     form page by page with the values `get_form_values` lists, up to `handoff.url`, the
     page the job was blocked on. There, call `hand_over` with the `url` and stop: do not
     go further, the tab is Harsh's now. Then ask `next_application` again.
2. `browser_navigate` to the apply URL (in the job's tab: `tab`, or the new one) and `browser_snapshot`. Call `record_step` with the
   `url` for every page you reach, the first one included; when it says `stop`, stop.
3. Account pages: `get_account` for the email to use. Click into the password field,
   then `fill_password` (you never see or type the password). After signing up or when the
   site sends a code, `get_verification` with `since` the time you submitted, and open
   only the link it returns. If the site refuses the address, `use_reserve_address` once.
4. On every page `record_step` comes first, before `resolve_questions` or anything else
   on it: the step cap is checked there. Before filling anything, `resolve_questions` with every screening question on the
   form, each worded exactly as the page shows it (numbers, prefixes and brackets
   included): the answer bank matches the page's own wording, so a shortened question
   looks unknown. If any comes back unknown the job is flagged; move on to the next job.
5. On a page with an upload slot, upload first: the staged files with `browser_file_upload`
   in the runbook's order, then, on a portal page with a separate Upload button next to the
   file field (Workday's My Experience), click it (choosing a file alone sends nothing there),
   then a fresh snapshot, and only then fill the page's fields
   (an upload may parse the CV and clear what was already filled, so nothing goes in
   before it, and never in the same call). Fill fields with `browser_type`,
   `browser_fill_form`, `browser_select_option` and `browser_click`. `staging.warnings` lists curated documents that were missing and left out: if
   the portal has an upload slot or question that needs one of them, `flag_job` with kind
   `unknown-page` and the document named in `detail`; never upload anything else in its place.
   Use only values from the job's personal fields, `get_personal_field`,
   `lookup_answer` and the staged letter text, and call `record_form_value` for every
   value you write, with its `source`.
6. When everything is filled and recorded, `ready_to_submit`. If it says `submit` true,
   click the real Submit button exactly once, then, with the page you landed on still
   open in the same tab, `record_submission` with only the job id: the pipeline takes the
   page HTML and a full-page screenshot itself, so never send either. In a dry run it
   ends the job instead; do not click.
7. Anything that needs Harsh (a CAPTCHA, a login you cannot do, a question or page you do
   not understand, an error) is `flag_job` with the `kind` and `detail`, then the next
   job, leaving its tab open. Never solve a CAPTCHA, never guess an answer, never click
   around to find out.
8. On LinkedIn, XING, StepStone and Indeed call `use_site` before every job-page view and
   open the page only when allowed (`ready_to_submit` counts applications on a board's own
   form or LinkedIn's Easy Apply, 5 a night there); at the first warning, unusual-activity
   notice, checkpoint, CAPTCHA or verification prompt call `report_site_warning` (or
   `flag_job` with kind captcha, which stops the board too) and leave that site for the
   night. Never log in anywhere.

## 5. Report

Call `get_status` and write Harsh a short summary in the chat: submitted (with dry-run
noted), queued for him with the reasons, flagged jobs with their reasons, failures, and
anything you could not do. Then `complete_phase` with `phase` reporting. The run's summary
file is written when it ends; when Harsh asks about a night later, read it with
`get_run_summary`.

## Waiting

`next_job` and `next_application` already hold an empty answer for up to 45 seconds and
return the moment a job exists, so when one returns `wait`, call it again at once; do not
call `wait` between them. Otherwise, to wait, call the pipeline's `wait` tool with `seconds` (at most 60). For a longer
`retryAfterSeconds`, call `wait` several times, 60 seconds at a time, until it has passed;
never ask for more than 60 in one call. It touches nothing, the browser included, so it is
safe while another agent uses the browser. Do not wait in a busy loop of other tool
calls. Call `wait` on its own in a turn, never together with other tool calls: parallel
calls run one after the other, so a wait in a batch delays all of them.

For a quick look at a run, call `get_status` with `states` (for example
`["selected","drafted"]`) to get only those jobs; `jobCounts` always lists every state.

## Stopping

When Harsh asks to stop, call `stop_run` with the `reason` and tell him its phase and the
jobs' states from `get_status`. A run stopped by LISA or by the end of the run window
continues with `resume_run` the next night.
