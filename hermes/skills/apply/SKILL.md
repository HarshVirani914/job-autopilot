---
name: apply
description: The judgement rules for tailoring one job's CV and cover letter inside the job-autopilot pipeline - reading the posting into its front matter, the fit verdict, and proposing a library sentence the approved library lacks. Load it from the tailoring task of the job-autopilot-run skill; the pipeline tools do everything else.
---

# Apply: judgement rules for tailoring one job

Every CV and letter is **assembled** from approved sentences, never written. The facts live
in the user's profile and story cards, the sentences in the approved library, the selection
rules in the selection config. The pipeline's commands do everything deterministic
(`run_cv`, `build_application`); you do the three things they cannot, each through one tool:

| You decide | Tool | Rules |
| --- | --- | --- |
| What the posting says | `record_job_posting` | [references/job-posting.md](references/job-posting.md) |
| Whether and how the user fits | `record_fit` | "The fit verdict" below |
| A sentence the library lacks | `propose_provisional` | [references/library.md](references/library.md), [references/company.md](references/company.md) for a company line |

The order, the tool names and what to do when a command fails are in the job-autopilot-run
skill, section "Tailoring one job". Nobody is asked anything while you tailor: the intake
answers (CV language, cover letter, send date, start date, contact) are set by the pipeline
or read from the posting, and the user reviews in the morning what could not be sent overnight.

## The fit verdict

`run_cv` with `command` fit lists the hard filters, every must-have (have / partially /
missing / needs judgement) and a proposed verdict. In `record_fit`:

1. For each "needs judgement" row, and each "partially" row you can settle, decide with a
   cited story card field as the evidence (have or partially), or mark it missing.
2. Give the verdict, **apply**, **fix-first** or **skip**, with a one-line reason. For
   fix-first say exactly what to fix (for example "build a small Make scenario"): the job is
   then held for the user's decision in the morning review.

## Cover letter content

Shape and limits: [references/cover-letter.md](references/cover-letter.md). The letter is flat
prose, 250 to 400 words, one page. Requirements are not gaps to confess: it leads with what
the user has done, and a must-have the CV does not show is never named in it. When the fit
rows say `missing` or `partially`, the pipeline adds one adaptability sentence itself; you do
not write one. A posting term with no fact behind it is a gap, never a proposal.

## Invariants

- Facts come from the profile, the story cards and the library only. A fact you were not
  given is left out, never guessed.
- Selection is the command's: to change what gets picked, change the front matter, the fit
  rows or the library through the tools, then call `build_application` again. Never pick
  items by hand, and never edit a generated file.
- A command that fails is a result to act on: read its output, fix the cause through the
  tool that owns it, run it again.
