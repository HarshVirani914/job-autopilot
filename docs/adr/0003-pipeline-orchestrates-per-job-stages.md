# The pipeline orchestrates; each job moves through its own stages

Agents used to drive a run by calling the pipeline's tools in order (`select_jobs`, `next_route`, `complete_phase`), and a run moved through phases as a whole. A confused or resumed agent broke the order: a run resumed after discovery selected no portal jobs, eleven jobs were tailored before staging found `documents.yml` missing, and roles already applied to were tailored again because the tracker and the run history were separate stores. We decided that the pipeline's own code sequences the work and hands agents one task at a time (they are workers), that each job moves through its own stages and resumes where it stopped, that every change is an appended event saying who made it and why, and that one ledger holds every job across runs, sources and the user's own applications. A run stops only when the model is unreachable; any other failure parks the job at its stage until the cause is fixed.

## Considered Options

- Keep agent-driven sequencing and add guards: rejected, since every new guard is one more rule each agent must follow and the dashboard cannot show a sequence that lives in an agent's context.
- Stop the run on repeated errors: rejected by the user; preflight before tailoring and parking a job at its stage keep the rest of the run going.
