---
name: apply
description: Runs a job application end to end — intake, JD parsing, fit gate, rule-based CV and cover-letter selection from the approved library, truth check, recruiter review, build, ATS check, tracker. Use when the user shares a job description or link, asks to apply, tailor a CV, or write a cover letter (Anschreiben) for a role.
---

# Apply

Every CV and letter is **assembled** from approved sentences, never written. The facts live
in `profile/personal_profile.yml` and `stories/*.yml`; the sentences in `library/`; the
selection rules in `config/selection.yml`. The CV commands (`node src/cv/main.ts`, run in the user data directory) do everything deterministic;
you do the judgement the scripts cannot: parsing the JD, the fit verdict, the recruiter read.

Run the steps in order. Each ends on a **done when** line; do not start the next step before
it holds. Two steps are **hard stops** that wait for the user.

## Step 1 — Intake

1. Create `applications/{Company}_{Role}/` (PascalCase segments joined by `_`, under 40 chars).
2. Save the JD text verbatim as the body of `job_posting.md` (front matter comes in Step 2).
3. Ask the user **one message** with all of:
   - CV language: English or German?
   - Cover letter: yes or no?
   - Anything they know about the company or a contact person (name, and Frau/Herr if known)?
   - The company's website, if they have it (optional; "no" is a fine answer).
   - The send date to print (default: today).
   - Their start date for this role (ask every time; never computed).

**Done when** all answers are in (the website may be "none").

## Step 2 — Parse the JD

Write the YAML front matter of `job_posting.md` exactly as specified in
[references/job-posting.md](references/job-posting.md): location, work mode, role type,
hours, start, duration, language levels, must-haves, nice-to-haves, responsibilities, and
**who screens it and what that reader worries about**. Copy must-haves in the JD's own
words, one per list item. Unknown values are `unknown` / `null`; never guess.

**Done when** `node src/cv/main.ts fit applications/{app}` runs without a front-matter error.

## Step 2b — Company picture (letters only)

Write `applications/{app}/company.md` by [references/company.md](references/company.md):
from the website the user gave (career, about, services pages and a few of their articles),
or, with no website, from the JD alone (what the role is for, written as the company's
likely goal, marked `basis: jd`). Every point carries its URL or "JD"; anything not read
today goes under "not verified, don't quote". Set `company_website` in the front matter
when there is one.

**Done when** `company.md` names why the role exists and the reader's worries map to facts.

## Step 3 — Fit gate (HARD STOP)

1. `node src/cv/main.ts fit applications/{app}` writes `fit.md` with the hard filters, every
   must-have (have / partially / missing / needs judgement), and a proposed verdict.
2. Complete `fit.md`: for each "needs judgement" or "partially" row, decide with a cited
   story (`stories/{id}.yml`) or mark missing. Then write the final verdict:
   **apply**, **fix first** (say exactly what to fix, e.g. "build a small Make scenario"),
   or **skip**, with a one-line reason.
3. Add the tracker row: `node src/cv/main.ts tracker add --company "…" --role "…" --folder applications/{app} --url "…" --status Evaluated --verdict "<verdict>"`.
4. Show the user the verdict, the flagged rows, and the missing must-haves. **Wait for their
   decision.** Skip → `node src/cv/main.ts tracker set {app} Skipped` and stop.

**Done when** the user has said to proceed.

## Step 4 — Select

`node src/cv/main.ts select applications/{app}` writes `cv.content.yml`, `cover-letter.content.yml`
(if requested) and `decisions.md` with every choice and its score. Selection is the
script's, not yours: to change what gets picked, change `config/selection.yml` or the
library and rerun. Never hand-pick in the YAML.

**Done when** the three files exist and `decisions.md` names the angle.

## Step 5 — Assemble (limited edits only)

The generated files already are the CV and letter. Two edits are allowed, written as
`{ lib: <id>, text: "<edited>" }`:

- swap a term for its synonym from `config/synonyms.yml` to mirror the JD's wording;
- shorten an item by removing a clause.

The library is the default, not a ceiling. When the JD asks for something the selected
text does not say, extend the library instead of forcing a fit. Send the user **one message**
with every proposal (EN + DE, with the story field each fact comes from, per
[references/library.md](references/library.md)):

- the company layer from `company.md` (`company:` in `library/cover-letter-blocks.yml`,
  `for_app` = this folder): one **opening** (their problem or goal in their words → what
  this role changes → the user's through-line; with `basis: jd`, the role's purpose plus
  honest curiosity to understand and contribute) and one or two **bridges** (their
  principle → the matching fact from a story, `after: <story id>`);
- one item per term under "Proposal candidates" in `decisions.md` (JD terms the user has in
  their stories but no selected item mentions) that is worth saying for this job;
- a synonym pair for `config/synonyms.yml` when the JD names a thing the user did under a
  different word.

Save the approved ones, rerun Step 4. A JD term with no fact behind it is a gap, never a
proposal.

Requirements are not gaps to confess. The letter leads with what the user has done; a
must-have the CV does not show is never named in it. When the fit gate marks one
`missing` or `partially`, the script adds one adaptability sentence (config
`letter.adaptability`) that lets the reader sense how fast they learn, with evidence.
`preference` rows ("idealerweise", "a plus") need nothing. Only when the user asks for it,
add the `learn-once` block (slot `{tool}`) — once per letter, never an analogy.

**Done when** every item in both files is a `lib` reference.

## Step 6 — Truth check

1. `node src/cv/main.ts check-truth applications/{app}` must print `✓ truth check passed`. It
   fails on any non-library text, disallowed edit, unknown number, skill outside the
   profile, must-not-claim phrase, analogy, or wrong duration. Fix the cause (library or
   config), never by rewording in place.
2. In `decisions.md` → "Factual claims and sources", list every factual claim in the
   letter with its source (`stories/…#field` or the JD). Company facts come only from the
   JD or from what the user provided.

**Done when** the script passes and every letter claim has a source.

## Step 7 — Recruiter read

Build first (`node src/cv/main.ts build applications/{app}`), then read `cv.pdf` and
`cover-letter.pdf` twice and write `review.md` using
[references/review.md](references/review.md): once as the screener named in the JD front
matter (40 seconds), once as the hiring manager. Fix every finding by changing selection
(config) or proposing library changes, then rerun Steps 4–6. A fix that needs the user (a
config rule, a library item, a fact) is marked `open` and listed in the Step 9 summary.

**Done when** `review.md` has both passes and each finding is `fixed`, `accepted: <reason>`, or `open`.

## Step 8 — Build and ATS check

1. `node src/cv/main.ts build applications/{app}` exits 0.
2. `node src/cv/main.ts ats-check applications/{app}` passes: sections in reading order, every
   bullet extracted in one piece, CV 1–2 pages, letter exactly 1 page.
3. Humanizer: the library text is already humanized. Run the `humanizer` skill on the
   assembled letter as a review. Any change it wants is a library edit (Step 5 rules);
   afterwards rerun Step 6 to prove no fact changed.

**Done when** build, ATS check and truth check all pass on the final files.

## Step 9 — Deliver

1. `node src/cv/main.ts tracker set {app} Drafting`.
2. Chat summary: fit verdict, angle, library items used (ids), top JD matches, missing
   must-haves, anything from `review.md` the user should know, and the paths to `cv.pdf` /
   `cover-letter.pdf`.

## Cover letters

Rules and structure: [references/cover-letter.md](references/cover-letter.md). The letter
is flat prose, 250–400 words, one page: company opening → best-matching story (+ bridge)
→ 1 supporting story (+ bridge) → adaptability sentence when needed → logistics
paragraph (always) → closing.

## Invariants

- Facts come from `profile/`, `stories/` and `library/` only. Missing information → ask the user.
- Never hand-edit generated `cv.html` / `cv.pdf` / `cover-letter.*`; the LaTeX files in
  `templates/` and pre-2026-09 application folders stay frozen.
- Bachelor's grade keeps its Indian scale label; no signature/date block on the CV.
- CV layout is single-column (`meta.layout: single`) unless the user hands the CV over in person.
- Tracker changes go through `node src/cv/main.ts tracker`.
