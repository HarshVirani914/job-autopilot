// The Agents page's commands: which harnesses are on this Mac, whether Otium's plugin is in
// each, whether it connects and when each last worked. The harnesses are stand-ins and the
// home folder is a scratch one; nothing of the user's is read or changed.

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { startCore, type Surface } from "./core-kit.ts";

function machine(t: TestContext, connects: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "otium-harness-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  mkdirSync(home);
  const stand = (name: string, listing = ""): string => {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${listing ? `[ "$1 $2" = "mcp list" ] && echo '${listing}'\n` : ""}exit 0\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const status = connects ? "✔ Connected" : "✘ Failed to connect — ECONNREFUSED";
  const env = {
    HOME: home,
    AUTOPILOT_CLAUDE_COMMAND: stand("claude", `plugin:otium-core:otium: http://127.0.0.1:8930/core/mcp (HTTP) - ${status}`),
    AUTOPILOT_CODEX_COMMAND: stand("codex"),
    AUTOPILOT_HERMES_COMMAND: join(dir, "no-hermes"),
    AUTOPILOT_OPENCODE_COMMAND: join(dir, "no-opencode"),
  };
  return { dir, home, env };
}

async function done(surface: Surface, command: string, input: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const answer = await surface.give(command, input);
  assert.equal(answer.refused, null, `${command}: ${answer.refused}`);
  return answer.data;
}

const row = (data: Record<string, any>, harness: string): Record<string, any> => data["harnesses"].find((h: any) => h.harness === harness);

test("each harness is listed with whether it is here, whether the plugin is in it, and when it last worked", async (t) => {
  const m = machine(t, true);
  const { http, pipeline } = await startCore(t, { env: m.env });
  const first = await done(http, "list_harnesses");
  assert.deepEqual(first["harnesses"].map((h: any) => h.harness), ["claude", "codex", "opencode", "hermes"]);
  assert.equal(row(first, "claude").found, true);
  assert.equal(row(first, "claude").installed, false);
  assert.equal(row(first, "claude").lastRun, null);
  assert.equal(row(first, "hermes").found, false);
  assert.equal(row(first, "hermes").installable, false);
  assert.equal(row(first, "opencode").installable, true);

  await done(http, "install_plugin", { harness: "claude" });
  assert.equal(row(await done(http, "list_harnesses"), "claude").installed, true);
  assert.equal(row(await done(http, "list_harnesses"), "codex").installed, false);

  // Claude Code starts a dry run through the tools; the list says so from the events.
  const client = new Client({ name: "claude-code", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/core/mcp", pipeline.url), { requestInit: { headers: { Authorization: `Bearer ${pipeline.token}` } } }));
  t.after(() => client.close());
  await client.callTool({ name: "start_run", arguments: { dry_run: true } });
  const last = row(await done(http, "list_harnesses"), "claude").lastRun;
  assert.equal(last.kind, "run_started");
  assert.equal(row(await done(http, "list_harnesses"), "codex").lastRun, null);

  await done(http, "remove_plugin", { harness: "claude" });
  assert.equal(row(await done(http, "list_harnesses"), "claude").installed, false);
});

test("a browser tool of the harness's own is named", async (t) => {
  const m = machine(t, true);
  writeFileSync(join(m.home, ".claude.json"), JSON.stringify({ mcpServers: { playwright: { command: "x" }, notes: { command: "y" } } }));
  mkdirSync(join(m.home, ".codex"));
  writeFileSync(join(m.home, ".codex", "config.toml"), '[mcp_servers.chrome-devtools]\ncommand = "x"\n');
  const { http } = await startCore(t, { env: m.env });
  const list = await done(http, "list_harnesses");
  assert.deepEqual(row(list, "claude").ownBrowsers, ["playwright"]);
  assert.deepEqual(row(list, "codex").ownBrowsers, ["chrome-devtools"]);
});

test("whether Claude Code connects is asked of it, and Codex says it cannot be asked", async (t) => {
  const yes = machine(t, true);
  const a = await startCore(t, { env: yes.env });
  const ok = await done(a.http, "check_harness", { harness: "claude" });
  assert.equal(ok["connects"], true);
  const no = machine(t, false);
  const b = await startCore(t, { env: no.env });
  const bad = await done(b.http, "check_harness", { harness: "claude" });
  assert.equal(bad["connects"], false);
  assert.match(bad["said"], /ECONNREFUSED/);
  assert.equal((await done(b.http, "check_harness", { harness: "codex" }))["connects"], null);
});
