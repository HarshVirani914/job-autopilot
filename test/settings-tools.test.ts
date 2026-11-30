// What an agent can do with the settings: read them, and nothing else. The pipeline server is
// started as an agent's MCP client sees it; the tool list is checked for any way to write.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { PROFILE } from "./discovery-kit.ts";
import { PipelineHarness } from "./harness.ts";
import { Settings } from "../src/settings/store.ts";

let harness: PipelineHarness;
let data: string;
let historyBefore: number;

before(async () => {
  data = mkdtempSync(join(tmpdir(), "otium-settings-tools-"));
  // The user's choices, made in the dashboard: the server only reads them.
  const settings = Settings.open(data);
  settings.apply({ set: { "pipeline.caps.linkedin.applications": 3, "search.batch_size": 7, "agent.kind": "claude" } }, "dashboard");
  settings.close();
  harness = new PipelineHarness({ AUTOPILOT_DATA: data, AUTOPILOT_PROFILE: PROFILE });
  await harness.start();
  // The server's first start imported the shipped search.yml around the user's choices.
  const after = Settings.open(data);
  historyBefore = after.history().length;
  after.close();
});

after(async () => {
  await harness.dispose();
});

type Entry = { key: string; topic: string; value: unknown; default: unknown; setByUser: boolean };

test("get_settings gives the values the user made, with their defaults, by topic or by key", async () => {
  const caps = await harness.call("get_settings", { key: "pipeline.caps.linkedin" });
  assert.equal(caps.isError, false, caps.text);
  const applications = (caps.data["settings"] as Entry[]).find((s) => s.key === "pipeline.caps.linkedin.applications");
  assert.deepEqual([applications?.value, applications?.default, applications?.setByUser], [3, 5, true]);
  assert.equal(caps.data["readOnly"], true);

  const topic = await harness.call("get_settings", { topic: "Scoring and selection" });
  const batch = (topic.data["settings"] as Entry[]).find((s) => s.key === "search.batch_size");
  assert.deepEqual([batch?.value, batch?.setByUser], [7, true]);
  assert.ok((topic.data["settings"] as Entry[]).every((s) => s.topic === "Scoring and selection"));

  const missing = await harness.call("get_settings", { key: "nothing.here" });
  assert.equal(missing.isError, true);
});

test("an agent has no tool that changes a setting or a secret, and the one that reads says it is read-only", async () => {
  const tools = await harness.listTools();
  assert.ok(tools.includes("get_settings"));
  assert.deepEqual(tools.filter((t) => /setting|config|secret|token|cap|pacing/.test(t) && !/^(use_site|get_site_limits)$/.test(t)), ["get_settings"], "the only tool about settings reads them");
  const described = (await harness.toolDescriptions())["get_settings"] ?? "";
  assert.match(described, /READ-ONLY/);
  assert.match(described, /caps, pacing, model and secrets are the user's to change/);
  // Nothing an agent read changed: the user's values are as saved.
  const settings = Settings.open(data);
  assert.equal(settings.get("pipeline.caps.linkedin.applications"), 3);
  assert.equal(settings.history().length, historyBefore, "reading changed nothing");
  settings.close();
});
