# Security Policy

Job Autopilot runs an agent that fills in forms and creates accounts for you, so its security matters in two
ways: protecting your data and accounts, and keeping the agent inside its limits. This document says what we
treat as a security boundary, what we do not, and how to report a problem.

## Reporting a vulnerability

Report privately through a
[GitHub security advisory](https://github.com/HarshVirani914/job-autopilot/security/advisories/new). Please do
not open a public issue for a vulnerability.

A useful report has:

- what is wrong and how bad you think it is;
- the affected file and function, or the tool or route;
- your environment (`job-autopilot doctor --offline` output with anything personal removed, the commit, macOS and Node versions);
- steps to reproduce against `main`;
- which boundary below it crosses.

This is a small open-source project run by volunteers: expect an acknowledgement within a week, not a bug bounty.

## Supported versions

Only the latest commit on `main` is supported. The project is pre-1.0.

## Trust model

Job Autopilot is a **single-user, local** tool. The person running it is trusted; the **agent**, the **web
pages it visits** and the **model's output** are not.

### The boundaries we treat as load-bearing

1. **The agent has only two tools: the pipeline and the browser proxy.** While it works it has no shell, file, code,
   web, memory or other-service tool (Hermes: every other toolset disabled and every approval denied; Claude Code:
   `--strict-mcp-config`, only the two MCP servers allowed; Codex: a read-only sandbox). The launcher installers refuse a
   browser URL that bypasses the proxy.
2. **The browser proxy.** It redacts secrets from what the agent sees, refuses to act on a CAPTCHA or human-check
   element, uploads only files from the staging folder (symlinks followed), and opens only http(s) pages. A
   board's page opens only with a permit the pipeline's pacing hands out.
3. **Secrets stay with the pipeline.** The model key, mailbox password and vault key are in the macOS Keychain and go
   only to the pipeline process. The agent holds a bearer token for the pipeline and nothing else; passwords for
   portal accounts are in an `age`-encrypted vault and are typed into forms by the pipeline, not shown to the agent.
4. **Loopback only.** The pipeline, the browser proxy, the model proxy and the dashboard listen on `127.0.0.1`
   and refuse any request with an `Origin` or a cross-site `Sec-Fetch-Site` header, or a Host that is not their own
   address (DNS rebinding). No web page open on the Mac can use them.
5. **The pipeline owns the run.** The agent cannot skip phases, exceed the caps, submit a job twice, or submit a
   job the gate did not release; the state machine and the store enforce it, whatever the agent says.
6. **Your data stays yours.** The user data directory is never part of the repository. The scheduled GitHub Actions
   collection reads only public postings, never sees your data, and its output is checked for secrets and personal
   data before it is kept.
7. **Tokens never in argv.** The pipeline token reaches an agent through a `0600` file or an environment variable.

### What is defence in depth, not a boundary

- **Human-check detection** (CAPTCHAs, "verify you are human") is a set of heuristics. A page can look different
  from what they expect. A miss is a bug we want to hear about as a regular issue, but it is not a vulnerability.
- **The model.** A model can be wrong or be misled by a posting's text (prompt injection). The design assumes it can:
  the agent's tools and the pipeline's checks (approved facts only, the truth check, the gate, caps) limit what a
  misled agent can do. A posting that makes the agent say something untrue that passes those checks, or that gets it to
  use a tool outside its list, is in scope.
- **What Docker would add** and this setup does not have: a network allowlist for the pipeline and a Chrome that
  cannot see the Mac's files. Chrome runs as you, with a profile of its own.

### Out of scope

- Anything that requires an attacker to already control your Mac, your Keychain or your user account.
- A job board banning an account for automation: this is a risk of using the tool, not a vulnerability.
- Findings that depend on turning a protection off (for example running with the run window disabled).
- Denial of service against your own local services.

## Hardening tips for users

- Keep the repository outside `~/Desktop`, `~/Documents` and `~/Downloads` if you use the on-demand start.
- Use a **dedicated mailbox** for portal accounts, and a dedicated Chrome profile (the pipeline does).
- Start with a **dry run** and read the drafts before a live one.
- Keep your agent and Node up to date, and review `autopilot.env` and `pipeline.yml` before sharing logs.
- Do not share `runs/`, `autopilot.env` or your user data directory. They hold your state and personal details.

## Disclosure

We fix a confirmed issue on `main`, then publish a GitHub security advisory crediting the reporter, unless you
prefer to stay anonymous.
