# Hermes adapter (issue #27)

The adapter is the only Hermes-specific part of the repository: the profile generator
([`src/hermes/`](../src/hermes/)), the profile's identity ([`hermes/SOUL.md`](../hermes/SOUL.md))
and the orchestration skill ([`hermes/skills/job-autopilot-run/`](../hermes/skills/job-autopilot-run/SKILL.md)).
Another harness would replace these three and drive the same two MCP servers.

Checked against **Hermes Agent 0.23.1** (`nousresearch/hermes-agent:v0.23.1`, the agent
image's base; source checkout `3b4215785882`). Paths below are in the
[NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) repository at
that version: `website/docs/...` is its published documentation, the rest is its code.

## How the profile gets into the container

1. At every container start, the s6 cont-init hook
   [`docker/agent/hermes-profile.sh`](../docker/agent/hermes-profile.sh)
   (`/etc/cont-init.d/03-job-autopilot-profile`, after the image's own setup) runs
   `node src/hermes/main.ts install` as the `hermes` user.
2. It writes `/opt/data/profiles/job-autopilot/config.yaml` and `SOUL.md`, and replaces
   the default profile's `/opt/data/config.yaml` with an inert one. Edits made from
   Hermes.app are therefore lost at the next start; change the generator instead.
3. compose starts `hermes -p job-autopilot serve`. The backend serves every profile of
   the Hermes home, with `job-autopilot` preselected (its log says so); the default
   profile has no model, no tools and no MCP servers, so a chat there can do nothing.
4. It refuses to write the job profile, and the container does not start, when
   `PLAYWRIGHT_MCP_URL` is not the pipeline's browser proxy (`AUTOPILOT_BROWSER_PROXY`),
   or names the browser container (`AUTOPILOT_BROWSER_UPSTREAM`).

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
| `terminal`, `code_execution`, `file` | `terminal`, `process_manage`, `execute_code`, `read_file`, `write_file`, `patch`, `search_files` | commands, code and files in the agent container |
| `web`, `search`, `x_search` | `web_search`, `web_extract`, `x_search` | the web outside the egress allowlist |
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
  into the profile's own `skills/` in the Hermes data volume; the orchestration skill
  (`/opt/autopilot`, root-owned) and the apply skill (read-only bind mount) cannot be
  changed, although Hermes edits skills in `external_dirs` in place where it can
  (`website/docs/user-guide/features/skills.md`). `skills.creation_nudge_interval: 0`
  stops the prompts to write new skills.
- Bundled skills are synced into the Hermes home at start. They are instructions only;
  the tools they would need are off.
- A plugin installed into the Hermes home could register new toolsets. None is installed,
  and the profile is the only thing the stack writes there.

## Verified: Keychain secrets reach Hermes through the launcher's environment

**Through the launcher's environment, yes; through the `command` secrets provider, no.**

- `scripts/autopilot.sh` reads the Keychain on the Mac and passes the values to
  `docker compose` as environment variables; compose gives them to the agent container,
  and `hermes serve` inherits them (`docker/main-wrapper.sh` runs it under
  `with-contenv`).
- Hermes passes a stdio MCP server only the variables listed in its `env` (plus safe
  defaults) (`cli-config.yaml.example`, "MCP Servers"). The profile lists every
  `AUTOPILOT_*` and `MAILFLARE_*` variable and the egress proxy settings as `${NAME}`
  references, which Hermes resolves from its environment when it starts the server
  (`website/docs/reference/mcp-config-reference.md`, "Environment variable references").
  No value is written to a file; the test checks this with fake secrets.
- The `command` provider (`secrets.command`, `website/docs/user-guide/secrets/command.md`)
  runs a helper inside the Hermes process at startup. Hermes runs in the container, which
  cannot reach the Mac's Keychain, so a helper there would need the secrets in a file or a
  socket from the Mac: more exposure than the environment, for nothing gained.
- Hermes itself needs no secret: the LISA proxy adds the key, so the model provider has
  none. Its gateway sign-in (`HERMES_DASHBOARD_BASIC_AUTH_*`) comes from the environment.

## Other settings

| Setting | Value | Notes |
| --- | --- | --- |
| Model | `providers.lisa`: `http://127.0.0.1:4100/v1` (the pipeline's LISA proxy), `lisa-pro`; `fallback_providers`: `lisa-vision` | Hermes resolves it as a custom OpenAI-compatible endpoint with no key (checked) |
| Call timeout | `request_timeout_seconds: 300`, `stale_timeout_seconds: 300` | Hermes reads 300 s for `lisa` (checked) |
| Terminal | `backend: docker`, no forwarded variables, no cwd mount | the agent container has no Docker socket, so it fails closed; the toolset is off too |
| Approvals | `mode: manual`, `timeout: 30`, `cron_mode`/`unattended_mode`/`single_query_mode: deny`, `deny: ["*"]` | nothing is approved by default and nothing waits long; `deny` blocks every terminal command before any mode is consulted (`website/docs/user-guide/security.md`) |
| Delegation | 8 children, depth 1, `orchestrator_enabled: false`, `subagent_auto_approve: false` | a child's approval prompt is denied |
| Pipeline server | stdio `node /opt/autopilot/src/pipeline/main.ts`, tool timeout 400 s | a cv command may take 300 s; Hermes's own tool deadline is 420 s |
| Playwright | `http://127.0.0.1:8932/mcp` (the browser proxy), `browser_evaluate`, `browser_run_code` and `browser_install` excluded | a page script could read a password field back past the redaction |
| Skills | `external_dirs`: `/opt/autopilot/hermes/skills`, `/skills/resumes` | the apply skill is bind-mounted read-only from `Resumes/.claude/skills/apply` (`AUTOPILOT_APPLY_SKILL`) |

For #52 the installer already takes `AUTOPILOT_PIPELINE_MCP_URL` (the pipeline over HTTP
with `Authorization: Bearer ${AUTOPILOT_PIPELINE_TOKEN}`) and `AUTOPILOT_MODEL_URL`
(`http://pipeline:4100/v1`); setting those and `PLAYWRIGHT_MCP_URL` /
`AUTOPILOT_BROWSER_PROXY` to the pipeline container switches the profile over.

## Needs-you chat message (#24)

When a job needs Harsh while the run window is not open, the pipeline server posts a
message with the reason, the noVNC link and the review link (`src/review/notify.ts`).
Hermes 0.23.1 has one supported way for another process to post a message:
`hermes send --to <platform[:chat]>` (`hermes_cli`, `tools/send_message_tool.py`), which
delivers to a messaging platform Hermes is configured for, from its credentials in the
Hermes home, without the agent loop. Its platforms are `telegram`, `discord`, `slack`,
`signal`, `email`, `matrix` and the like (`gateway.config.Platform`); there is no target
for a Hermes.app chat. The only way into a desktop session is a Hermes plugin calling
`PluginContext.inject_message` (`tui_gateway/plugin_inject.py`), which queues the text
as a *prompt* in the live session and starts a turn: a prompt channel into the agent,
and no plugin is installed here.

So `AUTOPILOT_CHAT_TARGET` (compose, passed on to the pipeline server like every
`AUTOPILOT_*` variable, with `HERMES_HOME`) names a `hermes send` target, and the server
runs `hermes send --to <target> --quiet` with the message on stdin. It is empty by
default: no platform is configured, and the egress proxy reaches LISA and Mailflare only,
so a platform needs its host added to `docker/egress/allowlist.txt` and its credentials
in the Hermes home first. Until then the message is in the pipeline server's log, and the
job is in the review UI's queue either way.

The browser agent's Playwright tools exclude `browser_evaluate`. The your-turn banner is
put up by the pipeline itself: the browser proxy's `callTool` (for `hand_over`) and the
review UI's own Playwright MCP session call `browser_evaluate` directly, outside any tool
list Hermes builds; the agent never sees or calls it.

## How it was checked

- `test/hermes-profile.test.ts` runs the installer with the agent container's
  environment (from compose.yaml and the Dockerfile) and checks what it writes.
- Against Hermes 0.23.1 in the agent image (2026-11-18), with the generated profile:
  - Hermes's own resolution (`tui_gateway.server._load_enabled_toolsets` for the
    `desktop`, `cli` and `cron` platforms, `toolsets.session_disabled_toolsets`,
    `model_tools.get_tool_definitions`) gives exactly the tools listed above for the job
    profile, the same with every toolset enabled, and no tools for the default profile.
  - `providers.lisa` resolves to the proxy URL with a 300 s request timeout.
  - The rebuilt image starts, the cont-init hook writes the profile, and
    `hermes -p job-autopilot serve` reports `profile 'job-autopilot' preselected`.
  - `hermes -p job-autopilot mcp test pipeline` starts the pipeline server from the
    profile and lists its 39 tools; `mcp list` shows Playwright at the proxy with 3 tools
    excluded. The `${AUTOPILOT_LISA_KEY}` reference resolves to the container's value,
    and no secret appears anywhere under `/opt/data`.
- Not checked: a chat from Hermes.app on the Mac against this gateway with real LISA and
  the browser container (the acceptance run, #30).
