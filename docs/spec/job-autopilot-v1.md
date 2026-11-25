# Spec: Job Autopilot v1

## Problem Statement

Harsh is an M.Sc. AI & Robotics student in Hof looking for Werkstudent, internship and full-time AI roles in Germany and Europe. He already has a strong, truth-checked application pipeline in his `Resumes` repo: a fact base (profile, story cards), an approved text library, deterministic selection, truth and ATS checks, PDF build and a tracker. But every application still needs him at the keyboard for an hour or more: finding postings, pasting the job description, answering intake questions, approving the fit gate, filling portal forms, uploading documents, creating ATS accounts and clicking verification links. Ten applications sit in `Drafting` because the last mile (getting them submitted) is manual and slow.

He wants applications to go out while he sleeps, without giving up the accuracy rules his pipeline enforces, and without handing an autonomous agent access to the rest of his disk (his Desktop data folder also holds passport scans, residence permits, ID cards, recovery codes and API tokens). He also wants to choose the agent harness freely; today that is Hermes Agent, driven from its desktop app, with his university's LISA models.

## Solution

An overnight pipeline, started by Harsh from Hermes.app in the evening, that:

1. Scrapes about 40–60 fresh postings from company ATS boards, the Bundesagentur für Arbeit API, career-ops portals and (in the logged-in browser, under caps) LinkedIn, XING, StepStone and Indeed.
2. Drops duplicates against the tracker, applies the hard filters from his profile's logistics, scores the rest and keeps the top 15.
3. Tailors a CV and cover letter for each of the 15 in parallel by driving his existing `Resumes/cv/` pipeline, so every sentence still comes from the approved library or a provisional item traced to a story card.
4. Applies to them one by one in a real (non-headless) Chrome with a dedicated logged-in profile, creating ATS accounts and confirming emails itself when needed.
5. Submits automatically only the clean matches; everything else is drafted and queued.
6. Pauses any job that needs him (CAPTCHA, login, unknown question, critical new text), moves on, and lists it in a local review UI with a one-click handoff into the browser.
7. Writes a morning summary, updates the tracker, and later reads employer replies to move applications to Rejected or Interviewing.

All capability (files, browser, secrets, mail) lives inside Docker containers exposed as MCP tools, so the harness on the Mac is only a controller and any harness can drive the same tools.

## User Stories

### Starting and controlling a run

1. As Harsh, I want to start tonight's run from a chat in Hermes.app, so that I don't need a terminal to kick it off.
2. As Harsh, I want the run to stay inside a 22:00–07:00 window, so that it never competes with my day and unfinished jobs carry over to the next night.
3. As Harsh, I want one batch of 15 jobs per night, so that the volume stays manageable and reviewable.
4. As Harsh, I want a stop button in the review UI and an `autopilot stop` command, so that I can halt everything immediately.
5. As Harsh, I want a dry-run mode that does everything except the final Submit click, so that I can test safely after any change or upgrade.
6. As Harsh, I want the launcher to keep the Mac awake for the run window, so that a sleeping laptop doesn't kill the run.
7. As Harsh, I want a crashed run to resume from where it stopped, so that a crash doesn't waste the night or double-submit.

### Discovery and selection

8. As Harsh, I want my titles, keywords, locations, exclusions and freshness rules in one `search.yml`, so that I control what is searched in one place.
9. As Harsh, I want the search config seeded from career-ops `portals.yml` and my profile logistics, so that I don't start from scratch.
10. As Harsh, I want postings collected from company ATS boards (Greenhouse, Lever, Personio, SmartRecruiters, Workday) and the Bundesagentur API without logging in, so that discovery is cheap and low-risk.
11. As Harsh, I want LinkedIn, XING, StepStone and Indeed used for discovery, so that I see postings that only appear there.
12. As Harsh, I want a posting on a job board that links to a company application page to be applied to on that company page, so that my job-board accounts carry less risk.
13. As Harsh, I want postings I already applied to (same role or a near-duplicate at the same company) skipped, so that I never apply twice; a different team at the same company is still allowed.
14. As Harsh, I want my logistics (location, on-site rules, hours, start date, study end) applied as hard filters before any tailoring, so that no effort is spent on roles I can't take.
15. As Harsh, I want postings requiring German above B2 (C1, native, fluent) filtered out, while "gute Deutschkenntnisse" or B2 pass, so that I only apply where my German fits.
16. As Harsh, I want the remaining postings scored by must-have coverage (50%), role type (25%: Werkstudent = internship > full-time starting after May 2027 > other full-time), freshness (15%) and angle match (10%), so that the best 15 are chosen.
17. As Harsh, I want the scoring breakdown visible per job, so that I can tune the weights.
17a. As Harsh, I want the same posting found on several sources (company board, Bundesagentur, a job board) treated as one job, so that it is scored and applied to once.
17b. As Harsh, I want each job to keep a stable id across runs and a first-seen / last-seen date, so that freshness is real and reposts are recognised.
17c. As Harsh, I want new, changed and removed postings detected by content, so that a changed posting is re-evaluated and a removed one is dropped.
17d. As Harsh, I want the German requirement read from CEFR levels and German or English phrasing ("B2", "C1", "verhandlungssicher", "fließend", "gute Deutschkenntnisse"), so that the German filter is accurate.
17e. As Harsh, I want the company list seeded from public lists, checked against the live endpoints, pruned when a company's board disappears, and grown from postings the pipeline finds, so that coverage improves without manual upkeep.
17f. As Harsh, I want every posting checked to still be open right before the browser opens it, so that no time is wasted on closed jobs.
17g. As Harsh, I want public sources (company ATS boards and the Bundesagentur API) collected every 6 hours by a scheduled GitHub Actions workflow in my private repository, so that postings are fresh and the night starts with jobs already collected.
17h. As Harsh, I want that scheduled collection to use no logins, no job boards, no secrets and no personal data, so that nothing sensitive ever reaches GitHub.
17i. As Harsh, I want the collected job data kept as a compressed workflow artefact or release asset rather than committed to git, so that the repository stays small.
17j. As Harsh, I want the nightly run to download the latest collected data set and fall back to local collection when it is missing or stale, so that a failed workflow never blocks the night.

### Tailoring

18. As Harsh, I want each of the 15 jobs tailored by its own agent in parallel, so that drafting finishes in reasonable time.
19. As Harsh, I want the agents to run my existing apply steps (JD front matter, fit, select, truth check, recruiter review, build, ATS check), so that every rule I already enforce still holds.
20. As Harsh, I want the per-job intake answers to default automatically (CV language follows the posting, cover letter whenever the form accepts one, start date from my profile rule, send date = the run's night, contact person from the posting or a generic greeting), so that no intake question blocks the night.
21. As Harsh, I want synonym swaps and shortening applied as today without asking, so that CVs mirror the posting's wording.
22. As Harsh, I want new sentences whose every fact, number and skill traces to a story card or my profile added as provisional items, used only for that one application, so that a good fit is not blocked overnight.
23. As Harsh, I want new numbers, new skills or tools, company claims, letter openings and German text always held for me, so that the riskiest text is never auto-approved.
24. As Harsh, I want to approve, edit or reject provisional items in the morning, and approved items promoted into the library, so that the library grows under my control.
25. As Harsh, I want the truth check to fail any application whose text isn't library or provisional-for-this-application, so that free writing can never slip through.
26. As Harsh, I want CV and letter files written into `Resumes/applications/{Company}_{Role}/` as today, so that my tracker, review tools and outreach skill keep working.

### The overnight submit gate

27. As Harsh, I want a job submitted overnight only when the fit verdict is apply with no missing must-haves, truth and ATS checks pass, no critical new text was needed, and every screening question was answered from my answer bank, so that only clean matches go out unattended.
28. As Harsh, I want every other job fully drafted and queued for one-click approval in the morning, so that borderline jobs cost me seconds, not an hour.
29. As Harsh, I want approved queued jobs submitted on the next night's run, so that the browser work stays in the run window.

### Applying in the browser

30. As Harsh, I want applications submitted one at a time in one real Chrome with a dedicated profile I logged into once, so that my sessions are reused and behaviour looks human.
31. As Harsh, I want the agent to upload the CV, cover letter, latest transcript, enrollment certificate (for Werkstudent and internship roles), dean's list certificate and TechStaunch experience letter according to `documents.yml`, so that the right documents go with each application.
32. As Harsh, I want everything merged into one "Anlagen" PDF in a fixed order when a portal has a single upload slot, so that no document is dropped.
33. As Harsh, I want the Oracle and Anthropic certificates not uploaded, because they are already on my CV.
34. As Harsh, I want the agent to paste the approved letter text when a portal has a text field instead of an upload, so that the letter still reaches the employer.
35. As Harsh, I want screening questions answered only from an approved `answers.yml`, so that the agent never invents salary, permit or notice-period answers.
36. As Harsh, I want a screening question my answers do not word exactly to be answered by the agent from my approved answers, profile and letter (recorded as written, with what it rests on), and only a required question nothing I gave answers to flag the job, so that a reworded "how did you hear about us" does not hold a job up. (Changed 2026-11-24: this replaced "any unseen screening question flags the job".)
37. As Harsh, I want personal form fields (address, nationality, salutation, salary per role type, date of birth only when required) filled from a new `application_details` block in my profile, so that the profile stays the single source of truth.
38. As Harsh, I want optional diversity and disability questions answered "prefer not to say", so that I don't disclose what isn't required.
39. As Harsh, I want a final screenshot and the confirmation page saved for every submission, so that I have proof of what was sent.
40. As Harsh, I want the agent to stop on any page it doesn't understand rather than click around, so that it never submits a half-filled or wrong form.
40a. As Harsh, I want each application system to have a runbook (how success is detected, upload order, step cap, how to find the real Submit button, where CAPTCHAs appear), so that known pitfalls are handled the same way every time.
40b. As Harsh, I want success detected from the URL or page state, not page wording, so that a review page is never mistaken for a submission or a refusal.
40c. As Harsh, I want a step cap per application, so that an agent stuck on a page stops and flags instead of burning the night.
40d. As Harsh, I want every answer the agent puts into a form tagged with its source (answers bank, profile field, story card) and confidence, so that I can audit what was said and why.

### Accounts and email

41. As Harsh, I want the agent to create ATS accounts (Workday, SuccessFactors and similar) itself with a generic address on my Mailflare domain, so that these portals don't block the night.
42. As Harsh, I want a second generic address available as a reserve, created when needed, so that a blocked address doesn't stop applications.
43. As Harsh, I want a unique generated password per site stored in an encrypted vault that the agent never sees, so that one breached portal exposes nothing else.
44. As Harsh, I want to open the vault from the review UI when I want to log in myself, so that the accounts stay usable by me.
45. As Harsh, I want verification links and codes fetched only from the expected sender in a short time window, so that the agent can't read my other mail.
46. As Harsh, I want my CV and letters to keep my main address, so that recruiters' replies reach my real inbox.

### Account safety on job boards

47. As Harsh, I want hard daily caps (LinkedIn 40 job-page views and 5 Easy Apply applications, XING 5, StepStone and Indeed 10 each), so that volume never looks automated.
47a. As Harsh, I want a LinkedIn posting that links to the company's website or an ATS applied to there, and Easy Apply used only when it is the posting's only way to apply, so that the employer's own channel comes first and my LinkedIn account does as little as possible. (Changed 2026-11-19, #71: this replaced "LinkedIn used for discovery only, with no Easy Apply automation".)
47b. As Harsh, I want a LinkedIn posting without a company application page applied to through Easy Apply with its tailored CV (never a CV LinkedIn keeps), its letter where asked, and answers from the answer bank, with every unknown question flagged and nothing submitted, so that good LinkedIn-only roles aren't lost. (Changed 2026-11-19, #71: this replaced "queued for me to apply manually".)
47c. As Harsh, I want the browser to act on LinkedIn only inside the Easy Apply modal of the job being applied to, never on messaging, connections, the profile, the search box or other postings, LinkedIn stopped for the night at its first warning, unusual-activity notice or CAPTCHA, and its login never automated, so that my LinkedIn account is never put at risk.
48. As Harsh, I want human-speed pacing and one tab per site, so that sessions look like a person browsing.
49. As Harsh, I want a site stopped for the day at its first warning, checkpoint or verification prompt, so that a flag never escalates into a ban.
50. As Harsh, I want no stealth plugins, fingerprint spoofing or CAPTCHA solving, so that I never break a site's rules in a way that risks my accounts.
51. As Harsh, I want the browser to use my home connection through this Mac, so that logged-in sites see a normal residential IP.

### Needing me: flags and handoff

52. As Harsh, I want a job that needs me paused with its state saved (URL, form progress, screenshot) and the run moving on, so that one blocker doesn't stall the batch.
53. As Harsh, I want a "needs you" queue in the review UI with the reason for each flag, so that I can clear it quickly in the morning.
54. As Harsh, I want a Resolve button that opens the job's tab in noVNC, so that I can solve a CAPTCHA or log in inside the same browser profile.
55. As Harsh, I want the agent to reuse the tab if it's still alive and otherwise refill the form up to the blocking step before handing over with a "your turn" banner, so that I never redo the agent's work.
56. As Harsh, I want agents to leave a tab alone while I'm working in it, so that we never fight over the page.
57. As Harsh, I want a Done button that hands control back and lets the agent finish from the current page, so that resolving takes seconds.
58. As Harsh, I want a message in my Hermes.app chat with the noVNC link when a block happens outside the run window, so that I can solve it right away when I'm awake.

### Morning review and reporting

59. As Harsh, I want a run summary file per night (submitted with proof, queued, flagged, errors, token and time use), so that I can read it or ask the agent to explain it.
60. As Harsh, I want a local review web app that shows the summary, the needs-you queue, provisional text, queued jobs and tracker history, so that I give all my inputs in one place.
61. As Harsh, I want answers I give to flagged questions offered for saving into `answers.yml`, so that the same question never blocks me twice.
62. As Harsh, I want new tracker statuses (Queued, NeedsYou, Submitted) and a channel field marking autopilot applications, so that I can see what the pipeline did.
63. As Harsh, I want tracker changes made only through the existing tracker script, so that the tracker stays consistent.

### Replies

64. As Harsh, I want employer replies in the dedicated mailbox classified (confirmation, rejection, interview invite, other), so that the tracker updates itself.
65. As Harsh, I want interview invites flagged in the review UI, so that I never miss one.
66. As Harsh, I want a confirmation email matched to its application, so that the submission screenshot can be deleted once it's no longer needed.

### Models and resilience

67. As Harsh, I want every agent to use `lisa-pro`, with `lisa-vision` as an automatic fallback on image errors, so that the pipeline uses my university models.
68. As Harsh, I want a warm-up request at the start of each run and 300-second call timeouts, so that LISA's cold start doesn't fail the first job.
69. As Harsh, I want failed model calls retried with exponential backoff (30 seconds up to 10 minutes) and the queue paused while LISA is down, so that short outages don't fail jobs.
70. As Harsh, I want the run to stop cleanly after more than 60 minutes of outage, write its summary and resume on the next start, so that a long outage costs nothing but time.
71. As Harsh, I want parallel agents to start at 8 and back off when median latency passes 30 seconds or on 429/5xx errors, so that the shared university server isn't overloaded.

### Security and data

72. As Harsh, I want the agent, pipeline and browser to run in Docker with only named folders mounted, so that nothing else on my disk is reachable.
73. As Harsh, I want my profile, stories, library, config and cv scripts mounted read-only, and only my applications folder and the provisional library file writable, so that agents can't change my facts.
74. As Harsh, I want only curated copies of upload documents mounted, never my original MSc, BSc, Germany or Certificates folders, so that passports, IDs, permits and tokens are never exposed.
75. As Harsh, I want the agent container on an internal network with an egress proxy allowing only LISA and Mailflare, so that a prompt injection can't exfiltrate data.
76. As Harsh, I want the browser container to receive no files from my disk except each job's staged uploads, so that the one container with open internet holds nothing sensitive.
77. As Harsh, I want secrets read from macOS Keychain by the launcher and passed as environment variables, so that no secret sits in a file or shell history.
78. As Harsh, I want the Hermes job profile to have its own built-in browser, computer-use and host tools turned off, so that the only way to act is through the container MCP tools.
79. As Harsh, I want step screenshots, agent logs, failed drafts and unselected scraped jobs deleted when an application finishes and after 15 days at the latest, so that personal data doesn't pile up.
80. As Harsh, I want the sent CV and letter kept permanently and the confirmation screenshot kept until its confirmation email arrives, so that I can see what I sent when an interview comes.

### Harness independence

81. As Harsh, I want the pipeline and browser exposed as standard MCP servers, so that Hermes, the DeepSeek harness or Claude Code can drive the same pipeline.
82. As Harsh, I want harness-specific setup (profile, skills, model config) kept in a thin adapter, so that switching harness doesn't touch pipeline logic.

### Testing and rollout

83. As Harsh, I want a mock application site with Greenhouse-, Workday- and Personio-style flows, uploads, screening questions, account creation, email verification and a fake CAPTCHA, so that the whole pipeline can be tested end to end with real submissions safely.
84. As Harsh, I want a dry-run against real postings that stops before Submit, so that real form layouts are checked before going live.
85. As Harsh, I want a staged rollout (nights 1–2 dry-run, nights 3–5 live on company ATS only, then job boards under caps), so that each new risk is added one at a time.

## Implementation Decisions

### Repositories and boundaries

- A new repository, `job-autopilot`, holds the Docker setup, the pipeline MCP server, the Hermes profile adapter, the configuration files (`search.yml`, `answers.yml`, `documents.yml`), the curated documents folder and the launcher. It is separate from the `Resumes` repository, whose code it uses as a black box.
- All code in `job-autopilot` (pipeline MCP server, adapters, review UI, mock application site, launcher scripts where practical) is TypeScript with strict type checking. The `Resumes` repository stays plain JavaScript (`.mjs`); `job-autopilot` calls its scripts as a black box and does not import them.
- The `Resumes` repository stays the single source of truth for facts and text. Its invariants (facts only from profile, stories and library; generated files never hand-edited; tracker changed only via its script) apply unchanged.

### Containers

> **Superseded (2026-11-20):** the Docker stack was removed to cut the overhead on an 8 GB
> Mac. Everything now runs as plain processes on the Mac (`scripts/autopilot.sh`; README,
> "Running on the Mac"). Kept from this section: the secrets reach the pipeline process
> only, Hermes has no host-acting toolsets and reaches Chrome only through the redacting
> browser proxy, and the browser proxy uploads only staged files. Given up: the egress
> allowlist and the container file isolation (stories 72, 75 and 76).

- **Agent container**: runs `hermes serve` with a dedicated `job-autopilot` profile, the pipeline MCP server and Node with the `Resumes/cv/` scripts. It sits on an internal Docker network. An egress proxy container allows outbound traffic only to LISA and Mailflare.
- **Browser container**: real Chrome on a virtual display (Xvfb) with a persistent profile volume, `@playwright/mcp` exposed over HTTP to the agent network, and noVNC for Harsh. It has open internet access and no bind mounts from the host disk.
- Mounts into the agent container: `Resumes/{profile, stories, library, config, cv}` read-only; `Resumes/applications/` read-write; `Resumes/library/provisional.yml` read-write; `job-autopilot/documents/` read-only. Docker volumes hold the vault, the run state and logs, and Hermes data.
- Nothing else from the host is mounted: in particular not `secrets/`, `Germany/`, `MSc/`, `Bsc/`, `Certificates/`, the rest of Desktop or `~/.ssh`.
- Hermes.app on the Mac connects to the containerised gateway as a remote gateway and is UI only.

### Harness adapter (Hermes)

- Provider: the existing LISA provider (`lisa-pro`) with a fallback-provider chain to `lisa-vision`. Call timeout 300 seconds.
- Docker terminal backend; built-in browser, computer-use and any host-acting toolsets disabled in the job profile; MCP servers limited to the pipeline server and Playwright.
- Delegation: up to 8 concurrent children initially, `subagent_auto_approve` enabled, depth 1.
- Approvals: unattended mode suited to batch runs, plus `approvals.deny` rules as a backstop. The containers are the real boundary.
- Skills: the `Resumes` apply skill and a new orchestration skill that tells the agent to drive the run only through pipeline tools.
- To verify at the first build step: the gateway can reach LISA through the egress proxy; the job profile can disable all built-in browser and computer-use tools; the Hermes `command` secrets provider (or the launcher's environment variables) can supply Keychain secrets.

### Pipeline MCP server (the main module and test seam)

A Node service written in TypeScript (strict mode, type-checked with `tsc` in CI) that owns all deterministic logic and run state. Agents call its tools; it never asks the model for decisions the rules can make. Tool groups:

- **Run control**: start run (with dry-run flag), get status, stop, resume. The run state machine moves through warm-up, discovery, selection, tailoring, applying and reporting, with per-job states (discovered, filtered, selected, drafting, drafted, released, queued, applying, needs-you, submitted, failed, skipped).
- **Discovery**: ingest postings from the adapters (ATS boards, Bundesagentur API, career-ops scanner output, job-board discovery), normalise them, dedupe against the tracker, apply hard filters from profile logistics and the German-level rule, score with configurable weights, and select the top N (default 15).
- **Discovery adapters**: one adapter per source, each with fetch and normalise steps into a single job shape (stable id, source, company, title, location, description, posted date, apply URL, first seen, last seen, content hash). Adapters: Greenhouse, Lever, Ashby, SmartRecruiters and Workday CXS, ported to TypeScript from the MIT-licensed ats-scrapers and work-in-germany projects (credited in the repository); Personio XML, Recruitee, Join, Workable (the per-account widget JSON; its XML feed is one file for all customers and cannot be read per company), softgarden and d.vinci written new; a Bundesagentur Jobsuche client written from the bundesAPI OpenAPI description (search with paging, job details, `v6` with `v4` fallback, low volume, treated as unofficial and allowed to fail without failing the run). Job-board discovery (LinkedIn, XING, StepStone, Indeed) runs in the logged-in browser under the caps. A LinkedIn posting is applied to through its company page; one without is applied to through Easy Apply (5 a night, #71).
- **Scheduled collection (GitHub Actions)**: a workflow in the private repository runs four times a day (and on dispatch, which the night launcher does itself when the newest set is 3 or more hours old, because GitHub delays and drops scheduled runs) and executes the same public-source adapters (ATS boards and Bundesagentur) headless, with no secrets and no job boards. It skips Workday, whose hosts answer GitHub's runners with a bot wall; the launcher reads those boards, and any other the set could not read, on the Mac. It writes the normalised data set with first-seen / last-seen and content hashes, compressed, as a workflow artefact or release asset; it never commits job data. The nightly run downloads the newest set, merges it with the previous one, adds browser-based job-board discovery, and falls back to running the public adapters locally when the set is missing or older than 12 hours.
- **Stable ids and dedupe**: the id is a hash of source and the source's own posting id. Cross-source duplicates are merged by normalised company, title and city. A content hash marks postings as new, changed or removed between runs.
- **Rate limiting**: a per-host limiter (concurrency and requests per second) for every adapter, with backoff on 403/429 and a per-host stop after bot-wall responses.
- **Company registry**: companies with their application system and board id, seeded from work-in-germany's list and ats-scrapers' CSVs (after checking each list's provenance), validated against the live endpoint, pruned after repeated 404s, and extended with boards discovered from postings. Non-commercial data sets (for example job-board-aggregator's `data/`) are not used.
- **German-level parser**: reads CEFR levels and German / English phrasing and returns a level and a confidence; the hard filter accepts up to B2 or "gute Deutschkenntnisse".
- **Open check**: right before a job enters the applying phase, a deterministic request checks the posting is still open (status code, known closed-posting redirects such as Greenhouse `?error=true`).
- **Tailoring**: hand an agent the next job to draft; run the `Resumes/cv/` commands (fit, select, check-truth, build, ats-check) and return their results; record JD front matter and fit rows written by the agent; record provisional library proposals with their critical or non-critical class.
- **Gate**: evaluate the overnight submit rule for each drafted job and either release it for applying or queue it for Harsh.
- **Applying**: hand the browser agent the next released job with its staged documents and resolved answers; `fill_password(site)` types a generated password into the focused field through the browser server without returning it; record submission proof; flag a job with a reason and saved form progress.
- **Runbooks per application system**: a data file per system (Greenhouse, Lever, Ashby, Personio, Recruitee, SmartRecruiters, Workday, SuccessFactors, Join and others as met) with success URL or page-state pattern, upload order (for example upload before filling fields where uploads reset the form), step cap, Submit-button rules (ignore hidden duplicates), demographic-field handling and known CAPTCHA or bot-wall points. The browser agent receives the runbook with each job. Modelled on the site notes published by the MIT-licensed AIHawk project.
- **Answer provenance**: every value written into a form is recorded with its source (answers bank entry, profile field, story card, generated document, or an answer the agent wrote from those) and a confidence; a required question none of them answers is left for Harsh, never made up.
- **Answers and personal data**: look up a screening question in `answers.yml` (exact and normalised match) and return the answer or "unknown"; resolve personal fields from the profile's `application_details`.
- **Mail**: `get_verification(company, since)` and `classify_replies()`, backed by a Mailflare MCP key limited to the dedicated mailbox with read and search tools only.
- **Caps and pacing**: per-site daily counters, the run window, the parallelism controller and the LISA health check, retry and pause policy.
- **Retention**: delete step artefacts when an application finishes and after 15 days at the latest; delete the confirmation screenshot once a confirmation email is matched.
- **Review UI**: a small local web app served by the same container, a thin view over the server's state, with actions for resolve/done, answering flags, provisional text decisions, approving or skipping queued jobs, opening the vault, and stopping the run.

### Changes to the `Resumes` repository

- The profile gains an `application_details` block (address, nationality, salutation, salary expectation per role type, date of birth). Harsh fills it once.
- The library gains `provisional.yml`. `check-truth` accepts a provisional item only for the application named in that item. Approving a provisional item moves it into the main library.
- The tracker gains the statuses `Queued`, `NeedsYou` and `Submitted` and a `channel` field (`autopilot` or manual), changed only via the tracker script.
- The apply skill is linked into the harness skill folder; it keeps its rules, and the orchestration skill replaces its two hard stops with the overnight gate and the morning review.

### Configuration files

- `search.yml`: titles in English and German, locations and remote rules, exclusions, freshness window, sources, score weights, batch size.
- `answers.yml`: approved screening-question answers, each with the question variants it covers.
- `documents.yml`: upload rules per document (when to include, language variant, order for merged PDFs).
- Caps, run window and model policy live in a pipeline config file with the values in this spec as defaults.

### Secrets and the vault

- The launcher reads the LISA key, the Mailflare key and the vault key from macOS Keychain and passes them to Docker Compose as environment variables. Only the services that need a secret receive it.
- The vault is an `age`-encrypted YAML file in a Docker volume, one entry per site (login email, password, created date). The password is Harsh's fixed one (`autopilot.sh vault set-default`) when he set it, else a generated 16-character one; `vault set <site>` sets one site's own.

### Accounts and email

- One generic address on the Mailflare domain is used for all ATS accounts; a second is created as a reserve when the first is blocked.
- CV and letters keep `harsh@harshvirani.dev`.

## Testing Decisions

- A good test drives a public seam and checks only external behaviour: what a tool returns, and the resulting state, tracker rows and files. Tests never assert on internal functions, call order or private data shapes, so the internals can be refactored freely.
- **Seam 1, the pipeline MCP server's tool interface** (primary). Tests act as an agent calling tools, with fixture job feeds, a fake LISA (scripted responses, injected outages, latency and 429s), a fake Mailflare MCP server and fixture applications. Covered: dedupe, hard filters, German-level rule, scoring and selection; every gate outcome; daily caps and the run window; parallelism backoff; LISA retry, pause, 60-minute stop and resume from saved state; crash mid-run with no double submission; answer lookup and unknown-question flags; `fill_password` never returning a secret; mailbox tools returning only matching sender and window; the needs-you, resolve and done handoff state; retention deletion; review UI actions; dry-run never reaching submit.
- Discovery adapters are tested through the same seam: the discovery tools run against recorded fixture responses for each source (including paging, 404, 403/429, bot-wall pages, closed-posting redirects and malformed entries), and tests check the normalised jobs, merged duplicates, change detection, German-level results and limiter behaviour that come out.
- The scheduled collection workflow runs the adapter tests on every push and checks that its artefact contains only normalised public posting data (no secrets, no personal data).
- Runbooks are checked against the mock application site in the acceptance run: each mock flow exercises one runbook rule (upload order, review page versus success page, hidden duplicate Submit button, step cap).
- **Seam 2, the existing `Resumes/cv/` command-line scripts** (already present). The pipeline treats them as a black box (exit code and output files). Their existing `node --test` suites (pipeline, build, tracker) with the fixtures under `cv/fixtures/` are the prior art and are extended for provisional items scoped to one application and for the new tracker statuses and channel field.
- **Acceptance run, not a code seam**: real Hermes on real LISA inside Docker against the mock application site (Greenhouse-, Workday- and Personio-style flows with uploads, screening questions, account creation through a test Mailflare mailbox, email verification and a fake CAPTCHA). It proves the browser behaviour and container wiring. It runs on demand before each rollout stage and after upgrades, not on every change, because model output is not deterministic.
- The LISA capability script in the repo (tool calling, tool round trip, image input, image plus tool, parallel load) is kept as a smoke check for the model endpoint.

## Out of Scope

- Solving CAPTCHAs, stealth plugins, browser fingerprint spoofing or any other bot-detection evasion.
- Any automated action on LinkedIn beyond the Easy Apply modal of a posting with no company page (#71): no messages, connection requests, profile edits or login.
- Committing job data to git, or running job-board (logged-in) discovery in GitHub Actions.
- Mass applying beyond one batch of 15 per night and the per-site daily caps.
- Writing CV or letter text outside the library and provisional rules; any change to the apply skill's accuracy invariants.
- Sending email on Harsh's behalf (Mailflare send stays behind its own confirmation, and the pipeline has no send tool).
- LinkedIn outreach, interview preparation and salary negotiation.
- Running on a VPS or other always-on machine; v1 runs on this Mac only.
- Push notifications (Telegram, macOS) and email summaries; v1 reports through the summary file, the review UI and Hermes.app chat.
- A fallback to a non-LISA model provider.
- Making the DeepSeek harness or Claude Code adapters production-ready; v1 ships the Hermes adapter only, though the MCP servers stay harness-neutral.

## Further Notes

- The DeepSeek harness (`dsh`) was evaluated first. It is a pre-release with announced breaking changes, an 8-subagent cap that fails instead of queuing, a file-only sandbox with no network allowlist, approvals that reject rather than allow when unattended, and a desktop app that always runs its host on the Mac. Hermes Agent 0.23.1 (stable) was chosen as the primary harness; `dsh` can connect to the same MCP servers later.
- LISA (Open WebUI 0.11.3) was tested with the capability script: `lisa-pro` supports tool calls, tool round trips and image input; `lisa-flash` rejects images; `lisa-vision` handles image plus tool call in one turn; 15 parallel small requests all returned 200 with a 6-second median. The first `lisa-pro` call took 137 seconds (a cold start).
- The first LISA API key was exposed in shell history during setup and must be revoked; the replacement lives in Keychain.
- Prerequisites before building: Harsh fills `application_details` in his profile, creates the generic Mailflare address and a mailbox-limited MCP key, and stores it in Keychain.
- Hermes's own default profile currently has a local terminal backend and real-profile browser access. The job profile must not inherit either.
- Prior art reviewed (2026-11-15). Reused with attribution (MIT): ashishtiwari03/work-in-germany (endpoint patterns, German company list, language and visa phrase lists, city list, first/last-seen model) and kalil0321/ats-scrapers (ATS adapters, normalised schema, company lists). Patterns only: Riley-Dorrington/job-board-aggregator (code MIT; its data is CC BY-NC and is not used), bundesAPI/jobsuche-api (API description), feder-cr/Jobs_Applier_AI_Agent (per-ATS site notes). Ideas only, no code because of their licences: Liam-Frost/AutoApply, DaKheera47/job-ops, rishilahoti/ashby-job-scraper. Avoided: Skyvern (AGPL, CAPTCHA and stealth features), LinkedIn Easy Apply bots, JobSpy's LinkedIn mode.
- Failure modes reported by those projects and designed for here: closed postings redirecting silently; Workday review pages misread; uploads wiping filled fields; agents looping on pointless key presses; hidden duplicate Submit buttons; Personio Turnstile and SmartRecruiters bot walls after a few hundred requests from one IP; board ids that 404 later; LinkedIn Easy Apply automation as the main cause of account bans.
- Decided 2026-11-15 after the prior-art review: public-source discovery runs in GitHub Actions every 6 hours, and LinkedIn is discovery only (the earlier allowance of 5 Easy Apply submissions a day is withdrawn). Changed on 2026-11-19 (#71): Easy Apply is automated again, 5 a night, only for a posting with no company page, with the browser limited to the held job's Easy Apply modal.
