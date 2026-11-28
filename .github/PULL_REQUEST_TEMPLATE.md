## What and why

<!-- What does this change, and why? Link the issue: #123 -->

## How I checked it

<!-- typecheck, the test files you ran, the acceptance run if applying or the agent skills changed -->

- [ ] `npm run typecheck`
- [ ] Tests for what I touched (`node --test test/<file>.test.ts`)
- [ ] Docs and CHANGELOG updated when behaviour changed

## Invariants

- [ ] The agent still cannot solve a CAPTCHA, log in to a job board, invent a fact, write a diversity answer, or submit twice
- [ ] No secret, personal data, `runs/` or `autopilot.env` in the diff
