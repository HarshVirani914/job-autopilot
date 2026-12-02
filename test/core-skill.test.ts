// The core run's agent skill against the commands it tells the agent to call: a tool it
// names that the core does not offer would stop a run at that step.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { AGENT_TOOLS } from "../src/accounts/browser-proxy.ts";
import { openCore } from "../src/core/core.ts";

const SKILL = new URL("../hermes/skills/otium-core/SKILL.md", import.meta.url);

test("every tool the core run skill names is one the agent has", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "otium-skill-"));
  const core = openCore(dir);
  t.after(() => {
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const offered = new Set([...core.commands("agent:test").map((c) => c.name), ...AGENT_TOOLS]);
  const named = [...readFileSync(SKILL, "utf8").matchAll(/`([a-z]+(?:_[a-z]+)+|wait|preflight)`/g)].map((m) => m[1] as string);
  assert.ok(named.includes("next_task"));
  // Backticked words that are inputs or answer fields, not tools.
  const fields = new Set(["dry_run", "task_id", "needs_you", "run_id"]);
  assert.deepEqual([...new Set(named)].filter((n) => !fields.has(n) && !offered.has(n)), []);
});

test("wait returns after the seconds asked, and no longer than a minute can be asked", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "otium-wait-"));
  const core = openCore(dir);
  t.after(() => {
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const started = Date.now();
  assert.deepEqual(await core.give("wait", { seconds: 1 }, "agent:test"), { waited: 1 });
  assert.ok(Date.now() - started >= 900);
  await assert.rejects(core.give("wait", { seconds: 61 }, "agent:test"), /wait: seconds/);
});
