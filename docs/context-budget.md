# What fills the agent's context, and how to keep it small

Measured 2026-11-24 from Hermes's request dumps of the job profile
(`~/.hermes/profiles/job-autopilot/sessions/request_dump_*.json`, sizes only) and the run
store (`run_usage`: the last real run made 10 model calls with 324,327 prompt tokens, about
32,000 per call).

## Where the characters go (orchestrator, one request)

| Part | Characters | Note |
| --- | --- | --- |
| Tool results in the history | 190,000-240,000 | `get_status` alone 108,000-109,000 (11-12 calls of about 9,000 each); `delegate_task` reports 44,000-60,000; `skill_view` 50,000 (the run skill, read twice) |
| System prompt | 21,000-41,000 | SOUL.md, the skills index, memory |
| Tool definitions | 14,000-20,000 | already deferred: see below |

So the tool definitions are not the problem here: what the agent read earlier stays in
every later call.

## How others keep tool definitions out of the context

- **Deferred loading with a search tool.** The model sees a few always-needed tools plus a
  search tool; the rest load when it searches for them. Anthropic's tool search tool
  (`defer_loading`) reports over 85% fewer definition tokens for large tool sets, and keeps
  3-5 frequently used tools loaded. [Anthropic docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool),
  [Anthropic engineering](https://www.anthropic.com/engineering/advanced-tool-use)
- **Hermes Tool Search.** The same idea in Hermes: MCP tools are replaced by three bridge
  tools (`tool_search`, `tool_describe`, `tool_call`) and a name-and-first-line listing
  capped at 4,000 tokens. It is on by default (`tools.tool_search.enabled: auto`) in the
  installed 0.23.1, and the dumps show it working: the pipeline's 57 tools never appear
  whole, the agent describes the ones it needs (about 8,000 characters for ten).
  [Hermes docs](https://hermes-agent.nousresearch.com/docs/user-guide/features/tool-search)
- **Code mode.** Tools are exposed as a code API the agent calls from a sandbox, so
  definitions load on demand and large results are filtered before the model sees them.
  Needs a sandboxed runtime. [Anthropic](https://www.anthropic.com/engineering/code-execution-with-mcp),
  [LeanIX](https://engineering.leanix.net/blog/code-mode)
- **Fewer, better-named tools and progressive discovery from the server.** MCP's client
  guidance: load a small tool set whole, switch to progressive discovery past about 1-5% of
  the context window. [MCP client best practices](https://modelcontextprotocol.io/docs/2025-03-26/develop/clients/client-best-practices.md),
  [The New Stack](https://thenewstack.io/how-to-reduce-mcp-token-bloat/)

Self-explanatory names matter with deferred loading: the listing shows the name and the
description's first sentence, so that sentence must say when to use the tool.

## What this repository does about it

- Done: `get_status` answers short job lines and leaves the discovered and filtered
  postings out unless asked (`states`, `detail`).
- Next: split the run skill (30,000 characters) by role, so the orchestrator, the tailors
  and the browser agent each read only their part; ask tailors and the browser agent for a
  one-line report per job instead of a long one; check that every tool description's
  first sentence says when to call it.
- Not worth it: hiding pipeline tools from the profile (they are already deferred, and the
  orchestrator uses tools no skill names, such as `get_application`).
