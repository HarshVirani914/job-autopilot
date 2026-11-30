# The dashboard

The review UI at `http://127.0.0.1:6090` (`otium open`). It is local: nothing in it is reachable
from another site, and it polls only while its tab is visible, so a tab left open does not keep the
on-demand stack running. The screenshots show a night against the built-in mock site.

![Tonight](images/dashboard-tonight.png)

The sidebar groups the pages; Past nights, Your facts and Settings fold open to their sub-pages. At its
foot it says whether the services answer and what the run is doing. Stop everything with `otium stop` or
the menu bar item (the dashboard cannot stop the services it is served by).

| Section | Page | What it is for |
| --- | --- | --- |
| Night | **Tonight** | Where the run is, as a line from Discover to Report. Start a dry or live night, stop or resume it, set the daily schedule, and turn on **Keep going** ([guide](setup/keep-going.md)). Until the model, mailbox, agent, job titles and job-board logins are in place it opens with a **Get ready** checklist that says what is missing and how to fix it. |
| Night | **Needs you** | Jobs the agent handed back: a CAPTCHA, a login, a question your answers do not cover, or critical new text. **Resolve** opens the job's tab in the agent's Chrome; **Done** hands it back with an optional note and the agent finishes it; **Remove** drops it. |
| Jobs | **Pipeline** | Every application in your tracker by status. Drag a card to change its status; open one for the documents that were sent. |
| Jobs | **Held for approval** | Drafted jobs the overnight gate held until you approve them. |
| Past nights | **Nights** | One row per night: what it sent, what it handed back, how long it took. Pick a night to read its report. |
| Past nights | **Documents**, **Employer replies** | The CV and letter written for each job (read only), and mail from employers. |
| Your facts | **Answers**, **New library text** | Answers to screening questions the agent could not fill, and proposed library sentences waiting for your approval. |
| Settings | **Model** | The endpoint, the main, fallback and screenshot models and the API key. **Load the endpoint's models** fills the suggestions from the endpoint itself; **Test** makes one real call. The key goes to the Keychain and is never shown again. |
| Settings | **Mailbox** | IMAP or Mailflare, the account address and a reserve address, with a **Test** that signs in. The mailbox password is stored by `otium init mail`; the page shows whether one is stored. |
| Settings | **Agent**, **Search**, **Nights and limits**, **Portal accounts** | The agent a Start runs in; job titles and words to leave out; the run window, time zone, pacing and per-board caps; the portal logins in the vault. |

Model and mailbox changes are read when the services start, so after saving the page tells you to restart them (`otium stop`, `otium start`, or the menu bar item). Search and night limits apply from the next night.

## Model settings

![Model settings](images/dashboard-model.png)

## Needs you

![Needs you](images/dashboard-needs-you.png)

A flagged job keeps its progress: the URL, the pages gone through, the form values recorded so far and
whether Submit was clicked. After **Done** the same agent resumes it; if the run has finished, the dashboard
starts a short apply-only run for it by itself.

## Pipeline

![Pipeline](images/dashboard-pipeline.png)

## On a phone

Tonight and Needs you also work on a phone on the same network.

<p><img src="images/dashboard-tonight-mobile.png" alt="Tonight on a phone" width="300"></p>
