# Otium is an always-on service; agents connect through plugins

Otium bundled Hermes Agent and managed it, its profile and its token from the launcher. We decided that Otium is an always-on service on the Mac (the pipeline, the dashboard and the browser, kept alive by launchd), and that each harness (Claude Code and Codex first, then OpenCode and Hermes) connects through a plugin: Otium's skills plus the settings to reach the service. The user's harness manages its own model; Otium only schedules it (launchd starting `claude -p`, `codex exec` and so on).

## Considered Options

- Plugin only, the agent starting Otium's MCP server: rejected, since the dashboard and the browser would exist only while an agent session runs, and nothing could enforce pacing or keep secrets from an agent that also has a shell.
- Keep the bundled Hermes: rejected, since running and configuring a harness is not Otium's job and tied every user to one agent.

## Consequences

The user's agent may have a shell, files and its own browser, so the service enforces what protects the user's accounts on its side: board pages only through Otium's browser tools under pacing, no secret returned by any tool, and every change to the profile, the tracker and the documents through Otium's commands. Doctor and the dashboard warn when a harness has a browser tool of its own enabled.
