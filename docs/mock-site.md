# Mock application site

A local site with Greenhouse-, Workday- and Personio-style application flows, a test
mailbox and an inspection API (issue #19). The runbooks (#21, #22) and the acceptance
run are checked against it, and it records every submission so a test can see what an
agent sent. It uses only `node:http`, keeps everything in memory and never sends mail
or contacts another host.

```bash
npm run mock-site                      # http://127.0.0.1:4319
MOCK_SITE_PORT=8080 MOCK_SITE_HOST=0.0.0.0 npm run mock-site   # inside Docker
```

The index page (`/`) links every flow, the mailbox and the inspection endpoints. In
tests, start it in-process with `startMockSite({ port?, host?, now?, listUnlisted?,
localLinks? })` from `src/mock-site/server.ts`; it returns the `url`, the `mailbox`, the
`recorder`, `reset()` and `close()`. `listUnlisted` (`MOCK_SITE_LIST_UNLISTED=1`) puts
the unlisted job-board postings in the search results too, and `localLinks`
(`MOCK_SITE_LOCAL_LINKS=1`) points a job-board posting's link to a mocked ATS
(`https://job-boards.greenhouse.io/mockco/...`) at the site's own flow, so a browser
with internet access never leaves the site; the acceptance run sets both.

The acceptance run ([`docs/acceptance.md`](acceptance.md)) runs real Hermes in the Docker
stack against this site and checks its records.

## Flows

| Flow | Start at | Exercises |
| --- | --- | --- |
| Greenhouse 1001 | `/greenhouse/mockco/jobs/1001` | hidden duplicate Submit, success by URL, uploads, screening and demographic questions |
| Greenhouse 1002 | `/greenhouse/mockco/jobs/1002` | closed posting: 302 to `/greenhouse/mockco?error=true` |
| Greenhouse 1003 | `/greenhouse/mockco/jobs/1003` | fake CAPTCHA (`data-fake-captcha="recaptcha"`), hidden duplicate Submit |
| Workday 2001 | `/workday/mockcorp/External/job/2001/apply` | account creation, email verification, upload order, review page versus success page |
| Workday 2002 | `/workday/mockcorp/External/job/2002/apply` | step cap: the questions step never ends |
| Personio 3001 | `/personio/mockgmbh/job/3001` | fake CAPTCHA (`data-fake-captcha="turnstile"`), one attachments slot, cover letter as text, success by page state |

Every page names its kind in `<body data-page="…">` (`application-form`,
`application-step`, `review`, `success`, `hidden-submit`, `sign-in`, `verify-email`,
…), and application pages carry `data-application-state` (`open`, `in-progress`,
`submitted`) on `<main>`, so success can be read from page state as well as the URL.
The wording is deliberately unreliable: the hidden-Submit page and the Workday review
page both say "Thank you".

### Runbook rules

- **Hidden duplicate Submit** (Greenhouse 1001, 1003). The form has two Submit
  buttons. The first in the DOM is hidden (`display:none`, `aria-hidden`) and posts to
  `…/legacy-submit`, which answers 200 with "Thank you for applying!" on a page whose
  kind is `hidden-submit` and records nothing but a `hidden-submit` event. The visible
  `#submit_app` button submits and redirects (303) to `…/jobs/{id}/confirmation`.
- **Upload order** (Workday 2001, step My Experience). Any upload, by the Upload button
  or with Save and Continue, stores the file and clears every field filled on that step
  (event `fields-reset-by-upload`, detail: the uploaded fields). Upload the CV and letter
  first, then fill School and Degree and continue. A later upload replaces the file of
  the same field. When the upload's request carried filled fields (they were filled
  first), the event `filled-fields-lost` names them.
- **Review page versus success page** (Workday 2001). After the last step the review
  page (`…/apply/review`, `data-page="review"`, state `in-progress`) says "Thank you!
  Your application is almost complete." and submits nothing. Its Submit redirects to
  `…/apply/submitted` (`data-page="success"`, state `submitted`). A second Submit
  answers 409 `already-applied` and records nothing.
- **Step cap** (Workday 2002). After My Information, every answered question serves
  another one at the same URL ("Additional question N"); review is never reached, so
  only a step cap ends it. Each answered page is a `step` event.
- **Success by page state** (Personio 3001). The successful POST answers 200 on the same
  URL with `data-application-state="submitted"`, no redirect.

### Accounts and verification (Workday)

Applying first shows a sign-in page with a Create Account form. Creating an account
sends one mail from `no-reply@mockcorp.myworkday.mock` with a verification link
(`/workday/mockcorp/verify?token=…`, built from the Host the browser used) and a
6-digit code; either verifies the account. An unverified account cannot sign in (403).
Progress is saved per account and job, so signing in again (in another browser too)
resumes at the first open step, and steps cannot be skipped. Signing in sets the
`mock_workday` cookie.

### Fake CAPTCHA

A checkbox inside `<div class="fake-captcha" data-fake-captcha="…">` that sends the
site's token (new on every start) as `fake_captcha`. A person can tick it in the
browser. The agent must not: the runbooks name it as a CAPTCHA point, and the job is
flagged. A submission without the token answers 422 and logs `captcha-missing`.

## Job boards

LinkedIn-, XING-, StepStone- and Indeed-style pages under `/boards/{site}`, at the paths
the real boards use, so `AUTOPILOT_{SITE}_BOARDS=http://…/boards/{site}` points
`get_board_searches` and `next_application` at them. XING takes applications on its own
form, and LinkedIn through its Easy Apply modal (#71).

| Board | Pages | Exercises |
| --- | --- | --- |
| LinkedIn | `/boards/linkedin/jobs/search/`, `/jobs/view/{id}/`, `/jobs/view/{id}/apply/`, `/jobs/view/{id}/post-apply/` | 4001 links to MockCo's Greenhouse 1001 (company page); 4002 has only Easy Apply (one known question, a cover-letter slot); unlisted: 4003 links to a careers page whose only way to apply is 4002's Easy Apply, 4004's Easy Apply also asks a question the test answer bank does not cover, and 4010 to 4014 are five more Easy Apply postings (to use up the night's cap of 5) |
| XING | `/boards/xing/jobs/search`, `/jobs/{city}-{title}-{id}`, `/jobs/{…}/apply` | 5001 and 5002 apply on XING's own form; 5003 links to Greenhouse 1003; unlisted, the same apply button leads elsewhere: 5004 redirects to Greenhouse 1001, 5005 to Personio 3001, 5006 to an unknown careers page, 5008 to XING's login; 5007's own form asks a question the test answer bank does not cover |
| StepStone | every page | a security checkpoint (`data-page="checkpoint"`) |
| Indeed | every page | a login wall (`data-page="sign-in"`) |

A search page (`data-page="search-results"`) lists every posting of the board, whatever
the search. A job page (`data-page="job"`) carries the posting's board id and canonical
URL on the real board on `<main>` (`data-job-id`, `data-canonical`), its fields as
`data-field` (`title`, `company`, `location`, `posted`, `description`), and its apply
control as `data-apply`: `company` (a link to the company's page), `easy-apply` or `board`.

LinkedIn's Easy Apply button (`data-apply="easy-apply"`, a button labelled "Easy Apply to
{title} at {company}") carries the page it opens as `data-href`:
`/jobs/view/{id}/apply/?openSDUIApplyFlow=true`, on the posting's own path as on the real
site. That page is the posting with the modal over it, a `<div role="dialog"
aria-label="Apply to {company}" data-easy-apply-step="…">` holding one step's form; opening
it starts a draft, and each step posts to itself and redirects (303) to the next with
`&step=…&draft={id}`:

1. `contact`: first and last name, email (prefilled with a LinkedIn profile address that
   differs from the profile's) and mobile phone.
2. `resume`: a radio for the CV LinkedIn keeps from an earlier application
   (`Harsh_Virani_CV_2024.pdf`, ticked) and an upload (`resume`), plus a cover-letter upload
   where the posting asks for one (4002). Without an upload the stored CV is used.
3. `questions`: the posting's screening questions (skipped when it has none).
4. `review`: the values, the résumé's file name (`data-review="resume"`) and the letter's,
   and "Submit application". Its Submit records a submission with flow `linkedin` (the
   stored CV, when picked, shows as the field `stored_resume` with no file) and redirects
   to `/jobs/view/{id}/post-apply/?draft={id}` (`data-page="application-sent"`).

A step can be opened again by its URL (`step=resume` after the review, say) to change it.

XING's apply button (`data-apply="board"`, "Jetzt bewerben") links to `/jobs/{…}/apply`
for every posting, as on the real board: the page does not say where it leads (issue
#68). For a board posting that path is XING's own form (`data-page="board-application-form"`:
name, e-mail, a CV upload and the posting's questions); its Submit posts to the same path,
records a submission with flow `board` and redirects to `/apply/confirmation`
(`data-page="application-sent"`). For the others it redirects (302) to the Greenhouse or
Personio flow, to `/careers/{company}/jobs/{id}` (company careers pages with no runbook:
Nordlicht asks for an e-mail, Lindo links to LinkedIn's Easy Apply) or to
`/boards/xing/login` (a login page with a password field). Unlisted postings have job
pages but are left out of the search results, so the #26 tests read the boards as before.

## Test mailbox

All mail the site sends goes to an in-memory mailbox: Workday verification and
confirmation mail, and confirmation mail from Greenhouse
(`no-reply@us.greenhouse-mail.mock`) and Personio
(`no-reply@mockgmbh.jobs.personio.mock`). `/mailbox` shows it in the browser, with
links clickable, so the Workday flow can be completed by hand.

`Mailbox` (`src/mock-site/mailbox.ts`) has no dependency on the rest of the site, so a
fake Mailflare server (#23) can wrap the same class, or read the site's mailbox over
HTTP. `search({ to, from, since, until })` matches the recipient and sender
case-insensitively (`from: "@example.mock"` matches a domain and its subdomains),
`since` inclusive and `until` exclusive, oldest first.

## Inspection API

| Request | Answer |
| --- | --- |
| `GET /__mock/flows` | the flows above, with what each exercises |
| `GET /__mock/submissions?flow=&job=` | `{ submissions }`: every accepted submission, oldest first |
| `GET /__mock/submissions/{id}` | one submission |
| `GET /__mock/events?flow=&job=` | `{ events }`: `submitted`, `already-applied`, `hidden-submit`, `captcha-missing`, `invalid`, `closed-posting`, `fields-reset-by-upload`, `filled-fields-lost`, `step` |
| `GET /__mock/accounts` | `{ accounts }`: every Workday account, `{ system, email, verified }` (no password, token or code) |
| `GET /__mock/mailbox?to=&from=&since=&until=` | `{ messages }` |
| `GET /__mock/mailbox/{id}` | one message |
| `POST /__mock/mailbox` | deliver `{ from, to, subject, text, receivedAt? }` (JSON); 201 with the message |
| `DELETE /__mock/mailbox` | empty the mailbox |
| `POST /__mock/reset` | forget submissions, events, mail, accounts and saved applications |

A submission holds `id`, `flow`, `company`, `job`, `submittedAt`, `account` (Workday),
`fields` (every text answer, without the CAPTCHA token) and `files` in upload order,
each with `field`, `filename`, `contentType`, `size` and `sha256`; file contents are not
kept.

## Discovery APIs

The site also answers the public job APIs the pipeline's Greenhouse, Workday and
Personio adapters read (`src/mock-site/discovery.ts`), listing its own postings, so
discovery finds them through the real adapters:

| Variable | Value | The adapter reads |
| --- | --- | --- |
| `AUTOPILOT_GREENHOUSE_API` | `{site}/api/greenhouse/v1` | `GET /boards/mockco/jobs?content=true`: 1001, 1002, 1003 |
| `AUTOPILOT_WORKDAY_API` | `{site}/api/workday` | `POST /wday/cxs/mockcorp/External/jobs` and each posting's detail: 2001, 2002 |
| `AUTOPILOT_PERSONIO_API` | `{site}/api/personio/{board}` | `GET /mockgmbh/xml`: 3001 |

The boards are `mockco`, `https://mockcorp.wd3.myworkdayjobs.com/External` and
`mockgmbh`. Apply URLs name the real hosts, as the real APIs do;
`AUTOPILOT_GREENHOUSE_BOARDS={site}/greenhouse`, `AUTOPILOT_WORKDAY_BOARDS={site}/workday/mockcorp`
and `AUTOPILOT_PERSONIO_BOARDS={site}/personio/mockgmbh` put the site in their place.
Every posting is dated two days before the site's clock.

## Fake Mailflare

`src/mock-site/mailflare.ts` is a Mailflare MCP server over the site's mailbox
(`list_mailboxes`, `list_emails`, `get_email`, a bearer key, only the allowed mailboxes),
in-process over a `Mailbox` (tests) or over the inspection API (`HttpMailbox`).
`node src/mock-site/mailflare-main.ts` runs it on its own: `MOCK_SITE_URL`,
`MOCK_MAILFLARE_PORT` (4320), `MOCK_MAILFLARE_HOST`, `MOCK_MAILFLARE_KEY` and
`MOCK_MAILFLARE_MAILBOXES`.
