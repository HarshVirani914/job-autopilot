# Running a night on a local model

A night can run on a model on your own machine (Ollama, llama.cpp), with no subscription
and no quota. The default path is Hermes plus our proxy pointed at the local server.

## Hermes with Ollama or llama.cpp (the supported path)

`job-autopilot init model` asks for the endpoint's base URL:

- Ollama: `http://localhost:11434/v1`
- llama.cpp: `http://localhost:8080/v1` (`llama-server`; tool calls need `--jinja`, which is
  on by default)

A server on this machine needs no key: init stores the placeholder `local` in the Keychain
and goes on to list the server's models (`/v1/models`) and ping the one you pick.

**Context.** A browser night sends whole pages, forms and the runbook, so the model needs a
context of 64k tokens or more. Init and `job-autopilot doctor` read what the server runs the
model with and warn when it is smaller:

- Ollama: `num_ctx` is set per model in a Modelfile. Without it Ollama uses its small
  default. Make one: `printf 'FROM qwen3\nPARAMETER num_ctx 65536\n' > Modelfile`, then
  `ollama create qwen3-64k -f Modelfile`, and pick `qwen3-64k` in init.
- llama.cpp: start the server with `-c 65536` (or more).

**Reliability.** A long night needs tool calls that hold up over hundreds of steps. A local
model is not on the verified list (`verified.json`) until the maintainers' acceptance run has
passed with it; you can run the opt-in check on your own at no cost
(`scripts/autopilot.sh acceptance --live`), and `doctor` says whether your model has passed.

## Other agents on a local model

These are possible but not wired into the dashboard; set them up in the agent itself.

- Claude Code: Ollama and llama.cpp speak the Anthropic Messages API. Set
  `ANTHROPIC_BASE_URL` to the server, `ANTHROPIC_AUTH_TOKEN=ollama` and
  `ANTHROPIC_API_KEY=""`, then pick the model with the model field in Settings > Agent.
- Codex: `codex --oss --local-provider ollama`.
- Antigravity CLI: local models are documented only for its Python SDK, not the CLI.

These come from the agents' documentation, not from a night we ran.
