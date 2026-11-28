# Hermes adapter (issue #27)

The adapter is the only Hermes-specific part of the repository: the profile generator
([`src/hermes/`](../src/hermes/)), the profile's identity ([`hermes/SOUL.md`](../hermes/SOUL.md))
and the orchestration skill ([`hermes/skills/job-autopilot-run/`](../hermes/skills/job-autopilot-run/SKILL.md)).
Another harness would replace these three and drive the same two MCP servers.

Checked against **Hermes Agent 0.23.1** (source checkout `3b4215785882`); the Mac runs
0.23.3 (installed from git into `~/.hermes/hermes-agent`). Paths below are in the
[NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) repository at
that version: `website/docs/...` is its published documentation, the rest is its code.

## How the profile gets into Hermes

1. `scripts/autopilot.sh up` runs `node src/hermes/main.ts install --home ~/.hermes
   --profile job-autopilot` once the pipeline, the browser and the review UI answer.
2. It writes `~/.hermes/profiles/job-autopilot/config.yaml`, `SOUL.md` and `.env`, and
   nothing else in the Hermes home: The user's own default profile is left alone. Edits made
   from Hermes.app to the job profile are lost at the next `up`; change the generator
   instead. The acceptance run writes a second profile, `job-autopilot-acceptance`.
3. `scripts/autopilot.sh run live|dry` starts `hermes -p job-autopilot chat -Q -s
   job-autopilot-run -q "Start a live run now."` in the background; Hermes.app shows the
   same profile, so the night can be started from a chat there as well.
4. It refuses to write the profile when `PLAYWRIGHT_MCP_URL` is not the pipeline's
   browser proxy (`AUTOPILOT_BROWSER_PROXY`), is Playwright MCP itself
   (`AUTOPILOT_BROWSER_UPSTREAM`), or, with the pipeline over HTTP, is not on the
   pipeline's host; when the model URL is not the LISA proxy on the pipeline's host; or
   when `AUTOPILOT_PIPELINE_TOKEN` is missing.

## Verified: every built-in browser and computer-use tool can be disabled

**Yes.** Two settings do it, and both were checked against Hermes's own code in the
agent image (see "How it was checked").

- `platform_toolsets.cli` lists the toolsets a session gets, one by one:
  `skills`, `todo`, `delegation`, `pipeline`, `playwright`. Desktop (Hermes.app) sessions
  resolve their toolsets from the `cli` row (`tui_gateway/agent_factory.py`,
  `_load_enabled_toolsets` calls `_get_platform_tools(cfg, "cli")`); cron uses `cron`.
  Naming MCP servers in the list makes it an allowlist: no other configured server is
  merged in (`hermes_cli/tools_config.py`, `_merge_mcp_servers`).
- `agent.disabled_toolsets` is subtracted **last**, from every session's tool list,
  whatever enabled the toolset: a composite bundle such as `hermes-cli`, the coding
  posture, `all`, or the toolsets the desktop client folds in itself
  (`model_tools.py`, `_select_tool_names`: "Disabled toolsets are always subtracted
  LAST"; `website/docs/reference/toolsets-reference.md`; Hermes issues #17309, #44499,
  #64503). Delegated children inherit the list (`agent/agent_init.py`, `_load_tools`;
  `website/docs/user-guide/features/delegation.md`, "Inherited Tool Access"), and so do
  the tool-search bridge and MCP refreshes.

The disabled toolsets are every 0.23.1 toolset that acts outside the two MCP servers
(`toolsets.py`, `TOOLSETS`):

| Toolset | Tools | Why it is off |
| --- | --- | --- |
| `browser` | `browser_exec`, `browser_cdp`, `browser_dialog`, `browser_vault` | Hermes's own Chromium (the image ships one) |
| `computer_use` | `computer_use` | desktop control through cua-driver |
| `desktop_ui` | `drive_preview`, `desktop_preview`, `read_terminal`, `read_window_below`, ... | acts on the Hermes.app window on the Mac, its in-app browser and terminal |
| `project`, `catalog` | `desktop_project`, `manage_catalog` | desktop workspaces, plugin installs |
| `terminal`, `code_execution`, `file` | `terminal`, `process_manage`, `execute_code`, `read_file`, `write_file`, `patch`, `search_files` | commands, code and files on the Mac |
| `web`, `search`, `x_search` | `web_search`, `web_extract`, `x_search` | the open web, outside the run |
| `vision`, `video`, `image_gen`, `video_gen`, `tts` | media tools | other model providers |
| `cronjob`, `kanban` | scheduling, shared boards | work outside the run |
| `memory`, `session_search` | `memory`, `session_search` | notes that would carry from one night (and one injected page) to the next |
| `clarify` | `clarify` | would block an unattended night waiting for an answer |
| `connections`, `discord`, `discord_admin`, `feishu_doc`, `feishu_drive` | connectors, messaging | other services |

What a session in the job profile can call, as Hermes computes it: `delegate_task`,
`skills_list`, `skill_view`, `skill_manage`, and the tool-search bridge (`tool_search`,
`tool_describe`, `tool_call`, which only reach tools the session has), plus the pipeline
server's and Playwright's tools. The same holds with every toolset enabled before the
subtraction.

Residual points:

- `skill_manage` stays (the `skills` toolset has no read-only variant). It writes only
  into the profile's own `skills/` in the Hermes home; the orchestration skill and the
  apply skill are read-only copies the launcher makes at every `up`
  (`runs/hermes-skills/run` and `runs/hermes-skills/resumes`, `chmod a-w`), so they cannot be
  changed, although Hermes edits skills in `external_dirs` in place where it can
  (`website/docs/user-guide/features/skills.md`). `skills.creation_nudge_interval: 0`
  stops the prompts to write new skills.
- Bundled skills are synced into the Hermes home at start. They are instructions only;
  the tools they would need are off.
- A plugin installed into the Hermes home could register new toolsets. None is installed,
  and the profile is the only thing the stack writes there.

## Keychain secrets never reach Hermes

- `scripts/autopilot.sh` reads the LISA, Mailflare and vault keys from the Keychain into
  shell variables it never exports, and exports them only in the subshell that starts the
  pipeline process. The browser, the review UI and Hermes never get them.
- The pipeline is an HTTP MCP server of its own (`http://127.0.0.1:8930/mcp`). The profile
  sends `Authorization: Bearer ${AUTOPILOT_PIPELINE_TOKEN}`, a reference Hermes resolves
  (`website/docs/reference/mcp-config-reference.md`, "Environment variable references").
  The token is random for each `up`, not a Keychain secret.
- Hermes 0.23.1 resolves `${NAME}` in `mcp_servers` from the profile's own `.env`
  (`$HERMES_HOME/profiles/job-autopilot/.env`, dotenv `NAME=value`) or a secret manager, and
  fails the server with "is not set in this profile's .env or secret source" otherwise
  (`tools/mcp_tool_config.py`). The installer therefore writes that file (mode 0600) at
  every `up`, for exactly the variables the profile references (the token), and never
  prints the values.
- Without `AUTOPILOT_PIPELINE_MCP_URL` (development) the installer writes a stdio server
  instead: Hermes passes a stdio MCP server only the variables listed in its `env`, and the
  profile lists every `AUTOPILOT_*` and `MAILFLARE_*` variable as `${NAME}` references.
- Hermes itself needs no secret: the LISA proxy adds the key, so the model provider has
  none.

## Other settings

| Setting | Value | Notes |
| --- | --- | --- |
| Model | `providers.lisa`: `http://127.0.0.1:4100/v1` (the pipeline's LISA proxy), `lisa-pro`; `fallback_providers`: `lisa-vision` (the first model of `AUTOPILOT_LISA_MODELS` and `AUTOPILOT_LISA_VISION_MODELS`) | Hermes resolves it as a custom OpenAI-compatible endpoint with no key (checked). The proxy sends a call naming a vision-chain model to the vision chain's working model and any other name to the text chain's, so a model LISA renamed or retired never fails Hermes on its name (#83) |
| Vision and long answers | `providers.lisa.models`: `supports_vision` for the first text and vision model (Hermes then passes MCP screenshots on as images); `tool_budget.mcp_result_size_chars` 100000 | checked 2026-11-22 with Hermes 0.23.3 on LISA: text drawn on a canvas was read back correctly |
| Call timeout | `request_timeout_seconds: 300`, `stale_timeout_seconds: 300` | Hermes reads 300 s for `lisa` (checked) |
| Terminal | `backend: docker`, no forwarded variables, no cwd mount | the toolset is off and every command denied; should one get through, it runs in a throwaway container with nothing of the Mac mounted, and Hermes holds no pipeline secret to leak |
| Approvals | `mode: manual`, `timeout: 30`, `cron_mode`/`unattended_mode`/`single_query_mode: deny`, `deny: ["*"]` | nothing is approved by default and nothing waits long; `deny` blocks every terminal command before any mode is consulted (`website/docs/user-guide/security.md`) |
| Delegation | 8 concurrent children, 20 for a headless `hermes chat -q` run (`oneshot_max_children`; Hermes defaults to 2, so a one-shot run would tailor jobs itself), depth 1, `orchestrator_enabled: false`, `subagent_auto_approve: true` (as the spec says) | a child never waits on an approval prompt nobody could answer; the `deny: ["*"]` rule and the disabled toolsets are unchanged and still bind it, so auto-approving has nothing dangerous to approve |
| Pipeline server | `http://127.0.0.1:8930/mcp` with `Authorization: Bearer ${AUTOPILOT_PIPELINE_TOKEN}`, tool timeout 400 s | a cv command may take 300 s and a `wait` call at most 60 s (#81: a longer wait is several calls), so every answer comes well inside it and no timeout counts toward Hermes's circuit breaker (4 failures shut the server out for about 40 s); Hermes's own tool deadline is 420 s. The pipeline keeps up to 64 MCP sessions and never closes one with a call in flight: closing the oldest dropped running calls' answers, which Hermes then waited out for the full 400 s |
| Playwright | `http://127.0.0.1:8932/mcp` (the browser proxy in the pipeline process), `browser_evaluate`, `browser_run_code`, `browser_run_code_unsafe` (the 0.0.84 name) and `browser_install` excluded; the proxy also lists and accepts only a fixed allowlist of tools for the agent (`AGENT_TOOLS` in `src/accounts/browser-proxy.ts`: no `browser_drop`, `browser_close`, `browser_network_request(s)`, nothing unreviewed) | a page script could read a password field back past the redaction |
| Skills | `external_dirs`: `runs/hermes-skills/run`, `runs/hermes-skills/resumes` | read-only copies, made at every `up`, of this repository's `hermes/skills` and of `Resumes/.claude/skills/apply` (`AUTOPILOT_APPLY_SKILL`); Hermes sees the apply skill and none of the other Resumes skills, and cannot edit either |

The launcher sets `AUTOPILOT_PIPELINE_MCP_URL`, `PLAYWRIGHT_MCP_URL` and
`AUTOPILOT_BROWSER_PROXY` to the pipeline process on 127.0.0.1 (#52).

## Needs-you chat message (#24)

When a job needs the user while the run window is not open, the pipeline server posts a
message with the reason, where the browser is and the review link (`src/review/notify.ts`).
Hermes 0.23.1 has one supported way for another process to post a message:
`hermes send --to <platform[:chat]>` (`hermes_cli`, `tools/send_message_tool.py`), which
delivers to a messaging platform Hermes is configured for, from its credentials in the
Hermes home, without the agent loop. Its platforms are `telegram`, `discord`, `slack`,
`signal`, `email`, `matrix` and the like (`gateway.config.Platform`); there is no target
for a Hermes.app chat. The only way into a desktop session is a Hermes plugin calling
`PluginContext.inject_message` (`tui_gateway/plugin_inject.py`), which queues the text
as a *prompt* in the live session and starts a turn: a prompt channel into the agent,
and no plugin is installed here.

On the Mac the launcher sets `AUTOPILOT_NOTIFY=mac` instead (#102): the message is a
macOS notification through `terminal-notifier`, and clicking it opens the review UI on the
job. `AUTOPILOT_CHAT_COMMAND` and `AUTOPILOT_CHAT_TARGET` still win when set.

So `AUTOPILOT_CHAT_TARGET` (passed through by the launcher to the pipeline process)
names a `hermes send` target, and the server runs `hermes send --to <target> --quiet`
with the message on stdin. It is empty by default: no platform is configured in the
Hermes home yet. Until one is, the message is in the pipeline server's log
(`runs/services/pipeline.log`), and the job is in the review UI's queue either way.

The browser agent's Playwright tools exclude `browser_evaluate`. The your-turn banner is
put up by the pipeline itself: the browser proxy's `callTool` (for `hand_over`) and the
review UI's own Playwright MCP session call `browser_evaluate` directly, outside any tool
list Hermes builds; the agent never sees or calls it.

## How it was checked

- `test/hermes-profile.test.ts` runs the installer with the environment
  `scripts/autopilot.sh` gives it and checks what it writes; `test/launcher.test.ts`
  checks which process gets which secret.
- Against Hermes 0.23.1 (2026-11-18), with the generated profile, when it still ran in a
  container:
  - Hermes's own resolution (`tui_gateway.server._load_enabled_toolsets` for the
    `desktop`, `cli` and `cron` platforms, `toolsets.session_disabled_toolsets`,
    `model_tools.get_tool_definitions`) gives exactly the tools listed above for the job
    profile, and the same with every toolset enabled.
  - `providers.lisa` resolves to the proxy URL with a 300 s request timeout.
  - `hermes -p job-autopilot mcp test pipeline` starts the pipeline server from the
    profile and lists its 39 tools; `mcp list` shows Playwright at the proxy with 3 tools
    excluded.
- #52 (pipeline as its own server): `test/pipeline-http.test.ts` drives the real server
  over Streamable HTTP with and without the token.
- Not yet checked on the Mac's own Hermes 0.23.3: the tool resolution above and a full
  run with real LISA (the acceptance run, #30).

## Apply now (#102)

The review UI's Apply now button starts Hermes itself, the way `scripts/autopilot.sh run`
does: `hermes -p <profile> chat -Q -s job-autopilot-run -q <message>`, detached, with its
pid in `runs/services/hermes.pid` and its output appended to `runs/services/hermes.log`
(`AUTOPILOT_HERMES_PROFILE`, `AUTOPILOT_HERMES_NAME` and `AUTOPILOT_SERVICES_DIR`, set by
the launcher; the acceptance stack uses its own profile and names). The message asks for
an apply-only run (`start_run` with `apply_only` true, section 1 of the run skill), or to
resume a stopped run. The button refuses while that Hermes is still running, so one
review UI never starts two.

With `AUTOPILOT_AUTO_APPLY=1` (the launcher's default, #104) the review UI also starts
Hermes this way by itself when a job the user handed back waits and no agent will take it:
an apply-only run after the run ended, a resume for a stopped run, or a message to carry
on with a running run in phase applying that has not moved for 10 minutes. Once per
hand-back at most.

## On-demand start (#105)

Hermes 0.23.3 gives an HTTP MCP server that does not answer when a chat opens three quick
retries (about 7 seconds), then parks it and probes every 5 minutes
(`tools/mcp_tool.py`, `_MAX_INITIAL_CONNECT_RETRIES`, `_PARKED_RETRY_INTERVAL`), and its
model calls go to the LISA proxy in the pipeline. So the stack cannot be started from
inside a chat; launchd holds the ports instead (the reference, On-demand start), and a connection
waits while the stack starts, well inside Hermes's 60-second connect timeout. Checked on
the Mac (2026-11-21): with no process running, one `hermes -p job-autopilot chat -Q -q`
message started the stack and got its `get_status` answer in 21 seconds. The profile's
token is the kept one in `runs/services/pipeline.token`, and an on-demand start leaves
the profile alone.
