# The dashboard

The review UI at `http://127.0.0.1:6090` (`otium open`). It is local: nothing in it is reachable
from another site, and it polls only while its tab is visible, so a tab left open does not keep the
on-demand stack running. The screenshots show a night against the built-in mock site.

![Run](images/dashboard-tonight.png)

The sidebar groups the pages; Past runs, Your facts and Settings fold open to their sub-pages. At its
foot it says whether the services answer and what the run is doing. Stop everything with `otium stop` or
the menu bar item (the dashboard cannot stop the services it is served by).

> The table below describes the dashboard of the first pipeline and is due for a rewrite.

| Section | Page | What it is for |
| --- | --- | --- |
| Run | **Run** | Where the run is: its phases as a stepper with the time each took, and its jobs split by outcome and listed. Start a dry or live night, stop or resume it, and set the daily schedule. Until the model, mailbox, agent, job titles and job-board logins are in place it opens with a **Get ready** checklist that says what is missing and how to fix it. |
| Run | **Needs you** | Jobs the agent handed back: a CAPTCHA, a login, a question your answers do not cover, or critical new text. **Resolve** opens the job's tab in the agent's Chrome; **Done** hands it back with an optional note and the agent finishes it; **Remove** drops it. |
| Jobs | **Pipeline** | Every application in your tracker as a table. The bar on top splits them by status and filters them; a column header sorts; the status of a row changes from the row; open one for the documents that were sent. |
| Jobs | **Held for approval** | Drafted jobs the overnight gate held until you approve them. |
| Past runs | **Runs** | One row per night: what it sent, what it handed back, how long it took. Pick a night to read its report. |
| Past runs | **Documents**, **Employer replies** | The CV and letter written for each job (read only), and mail from employers. |
| Your facts | **Answers**, **New library text** | Answers to screening questions the agent could not fill, and proposed library sentences waiting for your approval. |
| Settings | **Settings** | One page with a section list: **What to look for** (titles, leave-outs, places, remote regions, freshness, German level), **Job boards** (which boards the browser reads, their searches, place and age, and each board's caps), **Scoring** (weights, choosing early, jobs a run, how fast the boards are read), **A run** (search rounds, time zone, caps and pacing), **Notifications** (silent mode, quiet hours), **Agent**, **Model**, **Mailbox**, **Portal accounts**, **Keys and passwords** (stored or missing, never shown) and **Changes** (the history). |

Each section saves to the file that holds its values and is checked the way the pipeline reads it, so a change it would refuse is refused whole and the file stays as it was. A value with a line break is refused, and a stored secret (the model key, the mailbox password) is tied to its server and never shown again. The earlier addresses (`#model`, `#limits`, `#vault` and so on) still open their section.

Model and mailbox changes are read when the services start, so after saving the page tells you to restart them (`otium stop`, `otium start`, or the menu bar item). Search and night limits apply from the next night.

## Settings

![Settings: job boards and their caps](images/dashboard-model.png)

Every setting is kept by Otium, not in a file. Each section lists its settings with what they do; edit one and
the server checks it as you type (the same checks the pipeline makes) and shows what would change, old value to
new, before you save. A refused change saves nothing. A setting that has been changed has a link that resets it
to its default, and a setting the services read only at start says "needs a restart". Settings, Changes lists every
change with who made it. The same settings are in the terminal as `otium settings` ([reference](reference.md#settings)).

## Needs you

![Needs you](images/dashboard-needs-you.png)

A flagged job keeps its progress: the URL, the pages gone through, the form values recorded so far and
whether Submit was clicked. After **Done** the same agent resumes it; if the run has finished, the dashboard
starts a short apply-only run for it by itself.

## Pipeline

![Pipeline](images/dashboard-pipeline.png)

## On a phone

Run and Needs you also work on a phone on the same network.

<p><img src="images/dashboard-tonight-mobile.png" alt="Run on a phone" width="300"></p>
