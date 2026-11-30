# FAQ

## Is it safe to let an agent apply for me?

It is built so the agent cannot do much on its own. Every sentence comes from text you approved;
a proposal for one application is flagged and held until you approve it when it matters; it never
solves a CAPTCHA, never logs in to a job board for you and never writes a diversity answer. The
agent has no shell, file or web tool, reaches Chrome only through a redacting proxy and holds none of
your secrets. Still, run a **dry run** first and read what it drafts. See [SECURITY.md](../SECURITY.md).

## Does it break job boards' terms of service?

Automated applying can. LinkedIn, XING, StepStone and Indeed limit automation. The pipeline keeps
low volume (daily caps, random gaps, a window, stops on any warning) and uses your own logged-in
browser, but you are responsible for how you use it and for the accounts you put at risk.

## What does it cost?

The software is free (MIT). A night uses an agent: Hermes on a model endpoint you choose (a local
model costs nothing but electricity), or your own Claude, OpenAI or Google subscription with the other agents. A
full [acceptance run](acceptance.md) takes about an hour of model calls; nothing prompts you to run it.

## Which agent and model should I use?

Hermes Agent on a hosted model is the only combination that has passed the full acceptance run
([verified list](verified.md)). Claude Code and Codex are supported with a model and effort of your choice; Antigravity CLI
and OpenCode are attended. A combination that is not verified works as far as anyone knows: the
doctor says so in one line, and nothing is blocked.

## Can I use a local model?

Yes, any OpenAI-compatible endpoint, if it runs with a **64k context or more**.
See [local models](setup/local-models.md).

## Does it work on Linux or Windows?

Not yet. The launcher uses launchd, the Keychain and `caffeinate`. The agent installer detects
Linux and Windows layouts, but running a night is macOS only.

## Where is my data?

In your **user data directory** (`AUTOPILOT_DATA`, default `user/`, git-ignored): profile, stories, approved text,
answers, applications and tracker. Run state, proof and logs are in `runs/`; secrets in the macOS Keychain.
Nothing is sent anywhere except to the job boards, the model endpoint and your mailbox. A scheduled
GitHub Actions workflow collects only public postings and never sees your data.

## What does it do with my CV?

It never rewrites your claims. The CV and letter are assembled from your approved library, each sentence in English and German, picked
for the posting; a truth check fails any claim without a source, and the ATS check reads the PDF back.

## How does it decide which jobs to apply to?

It filters by the hard rules in your profile (where and when you can work, job type, languages), removes jobs already in
your tracker, scores the rest and keeps the best batch. A fit check against your facts then decides whether a job is
released for applying or queued for you.

## What if it crashes or my Mac sleeps?

The pipeline keeps the state: a run resumes from where it stopped and never submits twice. The launcher keeps the
Mac awake while a run works (on power), but closing the lid still sleeps it.

## Can it run in the day, or all the time?

Yes. A run starts at any hour: press Start, set a daily schedule, or use **Keep going** ([guide](setup/keep-going.md)) to run again and again.

## How do I stop it?

The **Stop the run** button in the dashboard, `otium run stop`, or `otium stop` for every service.

## How do I add a company or a job board?

Add a source in Settings, Job boards (company boards) for a system it already reads (see the
[reference](reference.md#discovery)). A new system needs an adapter: see [CONTRIBUTING.md](../CONTRIBUTING.md).
