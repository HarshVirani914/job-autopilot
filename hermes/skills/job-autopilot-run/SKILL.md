---
name: job-autopilot-run
description: Runs tonight's job-application batch end to end through the pipeline server's tools - start or resume the run, discovery, selection, parallel tailoring, the overnight gate, applying one job at a time in the browser, and the closing report. Use when Harsh asks to start, resume, stop or check tonight's run, a dry run, or the autopilot.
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

## 2. Phases

Work through the phases in order. After each, call `complete_phase` with the `phase` you
finished, then `get_status` to confirm the new phase.

- **warm-up**: `get_lisa`. When LISA is up (or the warm-up has answered), complete it.
  While it is down, wait (see Waiting) and check again.
- **discovery**: `run_discovery` with no arguments, then complete it.
- **selection**: `select_jobs` with no arguments, then complete it.
- **tailoring**: section 3, then `gate_jobs`, then complete it.
- **applying**: section 4, then complete it.
- **reporting**: section 5, then complete it; the run is finished.

## 3. Tailoring (parallel)

Read `get_lisa` for the parallelism limit (at most 8). Delegate that many tailoring
tasks at once, each with its own agent name (`tailor-1`, `tailor-2`, ...) and this brief:

> You tailor jobs for the job-autopilot pipeline, as agent `<name>`. Load the
> `job-autopilot-run` skill, section "Tailoring one job", and the Resumes `apply` skill
> for the judgement rules. Loop: `next_job` with `agent` `<name>`; when `job` is null
> and `wait` is null, stop and report how many jobs you finished; when `wait` is set,
> wait `wait.retryAfterSeconds` (see Waiting) and ask again. Report job ids and outcomes.

When every task has returned, call `get_status`. If selected jobs are left (a task
stopped early), delegate again. Then `gate_jobs`.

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

Delegate one applying task (agent `applier-1`) with this brief:

> You apply to released jobs for the job-autopilot pipeline, as agent `applier-1`, in the
> one Chrome window through the Playwright tools. Load the `job-autopilot-run` skill,
> section "Applying to one job". Loop: `next_application` with `agent` `applier-1`; when
> `job` is null and `wait` is null, stop and report; when `wait` is set, wait and ask
> again.

### Applying to one job

The job comes with its apply URL, staged documents, personal fields and runbook. Follow
the runbook: its upload order, step cap, Submit-button rules and CAPTCHA points.

Tabs: open every job in a **new tab** (`browser_tabs` with `action` new, then
`browser_navigate` to the apply URL), and **leave a flagged job's tab open**: never close
it or navigate it elsewhere, so Harsh can take it over from the review UI. While Harsh
holds a tab, every browser call is refused and `next_application` returns `wait` with
`reason` held: do not use the browser at all, wait and ask again.

1. If `job.submitClickedAt` is set, Submit was already clicked: never click it again.
   Look at the page and either record the submission or `flag_job`.
   If `handoff` is set, Harsh handed the job back:
   - `handoff.mode` continue: his tab is at `handoff.url`. `browser_tabs` with `action`
     list, select the tab showing that page, and carry on from it (do not open the apply
     URL again); call `record_step` for it and go on from step 3.
   - `handoff.mode` refill: his tab is gone. Open the apply URL in a new tab and fill the
     form page by page with the values `get_form_values` lists, up to `handoff.url`, the
     page the job was blocked on. There, call `hand_over` with the `url` and stop: do not
     go further, the tab is Harsh's now. Then ask `next_application` again.
2. `browser_navigate` to the apply URL (in the new tab) and `browser_snapshot`. Call `record_step` with the
   `url` for every page you reach, the first one included; when it says `stop`, stop.
3. Account pages: `get_account` for the email to use. Click into the password field,
   then `fill_password` (you never see or type the password). After signing up or when the
   site sends a code, `get_verification` with `since` the time you submitted, and open
   only the link it returns. If the site refuses the address, `use_reserve_address` once.
4. Before filling anything, `resolve_questions` with every screening question on the
   form. If any comes back unknown the job is flagged; move on to the next job.
5. Fill fields with `browser_type`, `browser_fill_form`, `browser_select_option` and
   `browser_click`; upload the staged files with `browser_file_upload` in the runbook's
   order. Use only values from the job's personal fields, `get_personal_field`,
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
8. On LinkedIn, XING, StepStone and Indeed call `use_site` before every job-page view or
   application and do it only when allowed; at the first warning, checkpoint or
   verification prompt call `report_site_warning` and leave that site for the night.

## 5. Report

Call `get_status` and write Harsh a short summary in the chat: submitted (with dry-run
noted), queued for him with the reasons, flagged jobs with their reasons, failures, and
anything you could not do. Then `complete_phase` with `phase` reporting.

## Waiting

You have no sleep command. To wait, call `browser_wait_for` with `time` set to the
seconds to wait, at most 60 per call, and repeat. Do not wait in a busy loop of other
tool calls.

## Stopping

When Harsh asks to stop, call `stop_run` with the `reason` and tell him its phase and the
jobs' states from `get_status`. A run stopped by LISA or by the end of the run window
continues with `resume_run` the next night.
