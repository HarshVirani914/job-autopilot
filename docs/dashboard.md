# The dashboard

The review UI at `http://127.0.0.1:6090` (`job-autopilot open`). It is local: nothing in it is reachable
from another site, and it polls only while its tab is visible, so a tab left open does not keep the
on-demand stack running. The screenshots show a night against the built-in mock site.

![Tonight](images/dashboard-tonight.png)

| Page | What it is for |
| --- | --- |
| **Tonight** | Where the run is, as a line from Discover to Report with each job as a station coloured by outcome. Start a dry or live night, stop or resume it, set the daily schedule, and turn on **Keep going** ([guide](setup/keep-going.md)). Shows which agent is driving and when it last called, and whether the job boards' sessions are still signed in. |
| **Needs you** | Jobs the agent handed back: a CAPTCHA, a login, a question your answers do not cover, or critical new text. **Resolve** opens the job's tab in the agent's Chrome; **Done** hands it back with an optional note and the agent finishes it; **Remove** drops it. |
| **Pipeline** | Every application in your tracker by status (Drafting, Queued for you, Needs you, Submitted, Interviewing, and more). Drag a card to change its status; open one for the documents that were sent. |
| **Library and answers** | The approved sentences a CV or letter may use, proposals waiting for your approval, and your answers to screening questions. Answering a question here is how a flagged job gets unblocked. |
| **History** | Every night: what it sent with proof, what it handed back, how long each phase took and what the model used. Also the application documents (read only) and employer replies. |
| **Settings** | What to search for and the nights' limits (run window, caps, pacing); the agent, its model and effort, the mailbox and the model endpoint; portal accounts in the vault. |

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
