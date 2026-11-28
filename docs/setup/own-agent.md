# Using Job Autopilot from your own agent

Job Autopilot does not need a particular agent. The pipeline server owns the run and its
state; any agent that has the pipeline's tools and the browser tools drives the same night.
So you can keep the agent, model and settings you already use and start the night from it.

## Which way fits

| | Who starts the night | Unattended | Models |
| --- | --- | --- | --- |
| Hermes (recommended) | the dashboard or the daily schedule | yes | any OpenAI-compatible endpoint (a provider, OpenRouter, Ollama, llama.cpp) |
| Claude Code, Codex | the dashboard or the schedule, headless | yes, within your plan or credit | your account's |
| Antigravity CLI, OpenCode, Cursor, any MCP client | you, from the agent | no: you are at the keyboard | your own |

Antigravity is not started headless: unattended it would approve every tool, and `agy`
cannot leave its own file and web tools out. Used attended, it asks before it uses them,
as it does for any work.

## Set it up

1. `job-autopilot init agents` finds the agents on your machine and installs Job Autopilot
   into the ones you pick, using each agent's own commands (so you can see and undo them):
   - Claude Code: a plugin (`claude plugin install job-autopilot@job-autopilot`), which asks
     for the pipeline token once and keeps it in the OS secure store.
   - Codex: the skills in `~/.agents/skills` and `codex mcp add`; init shows the one line
     for `config.toml` (the token's environment variable) because the command has none.
   - Antigravity: `agy plugin install` of a plugin built just for you; its MCP config holds
     the token because `agy` expands no variables, and the build folder is deleted after.
   - OpenCode: the skills in `~/.agents/skills` (it reads that folder too); init shows the
     `mcp` entry for your `opencode.json` with the token as `{env:AUTOPILOT_PIPELINE_TOKEN}`,
     because OpenCode versions lay that file out differently.
   - Any other agent: connect the pipeline (`http://127.0.0.1:8930/mcp`, header
     `Authorization: Bearer <token>`) and the browser proxy (`http://127.0.0.1:8932/mcp`)
     with its own MCP settings. The token is in `runs/services/pipeline.token` with the
     on-demand start installed.
2. `job-autopilot start` starts the services (or install the on-demand start once).

## Start a night

Open your agent and say: **"Start tonight's dry run with Job Autopilot."** It reads how from
the pipeline itself (the `get_runbook` tool) and follows it step by step. The first run is
always a dry run: it stops before every Submit. Watch it in the dashboard (`job-autopilot
open`), where each night shows the agent's name. Everything you decide there also works from
the agent, through the same tools.

`job-autopilot doctor` has an Agent section that checks, with no model call, that the stack
answers and the agent sees our servers.
