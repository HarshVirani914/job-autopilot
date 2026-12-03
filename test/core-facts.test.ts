// The profile and story cards in the core: imported from the user data directory, changed only
// by the user, kept as versions that can be seen and restored, exported back, and what tailoring
// reads. The test gives commands and reads what they show and the files they leave.

import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { startCore, type Surface } from "./core-kit.ts";
import { FRONT_MATTER, tailoringCore } from "./core-tasks-kit.ts";

const EXAMPLE = new URL("../examples/user-data", import.meta.url).pathname;
const STORY = "stories/northwind.yml";
const PROFILE_PATH = "profile/personal_profile.yml";

async function done(surface: Surface, command: string, input: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const answer = await surface.give(command, input);
  assert.equal(answer.refused, null, `${command}: ${answer.refused}`);
  return answer.data;
}

const withStories = (data: string): void => cpSync(join(EXAMPLE, "stories"), join(data, "stories"), { recursive: true });
const read = (data: string, path: string): string => readFileSync(join(data, path), "utf8");
const paths = (facts: { path: string }[]): string[] => facts.map((f) => f.path);

test("the import takes in the profile and every story card once, and changes no file", async (t) => {
  const { http, mcp, data } = await startCore(t, { seed: withStories });
  assert.deepEqual(await done(mcp, "list_facts"), { facts: [] });
  const before = read(data, STORY);
  const first = await done(http, "import_facts");
  assert.deepEqual(paths(first["added"]), [PROFILE_PATH, "stories/northwind.yml", "stories/price-watch.yml", "stories/ticket-triage.yml"]);
  assert.deepEqual(await done(http, "import_facts"), { added: [], unchanged: 4 });
  assert.equal(read(data, STORY), before);

  writeFileSync(join(data, STORY), `${before}note: edited by hand\n`);
  const listed = (await done(mcp, "list_facts"))["facts"].find((f: any) => f.path === STORY);
  assert.deepEqual([listed.version, listed.fileDiffers], [1, true]);
  assert.deepEqual((await done(http, "import_facts"))["added"], [{ path: STORY, version: 2 }]);
});

test("each approved edit is a version that shows what changed and can be restored", async (t) => {
  const { http, mcp, cli, data } = await startCore(t, { seed: withStories });
  await done(http, "import_facts");
  const original = read(data, STORY);
  const edited = original.replace('for_whom: "Northwind Logistics GmbH, a freight forwarder"', 'for_whom: "Northwind Logistics"');
  const saved = await done(http, "save_fact", { path: STORY, content: edited, based_on: 1, note: "shorter name" });
  assert.deepEqual([saved["version"], saved["note"], saved["content"]], [2, "shorter name", edited]);
  assert.deepEqual(saved["changes"].filter((c: any) => c.kind !== "same"), [
    { kind: "removed", text: 'for_whom: "Northwind Logistics GmbH, a freight forwarder"' },
    { kind: "added", text: 'for_whom: "Northwind Logistics"' },
  ]);
  assert.equal(read(data, STORY), original, "the user's file is not written");

  assert.equal((await http.give("save_fact", { path: STORY, content: edited, based_on: 1 })).refused, `${STORY} is at version 2, not 1. Read it again and redo your change.`);
  assert.match((await http.give("save_fact", { path: STORY, content: "id: [", based_on: 2 })).refused ?? "", /is not valid YAML/);
  assert.match((await http.give("save_fact", { path: PROFILE_PATH, content: "name: x\n", based_on: 1 })).refused ?? "", /logistics/);

  const restored = await done(http, "restore_fact", { path: STORY, version: 1 });
  assert.deepEqual([restored["version"], restored["content"], restored["versions"].map((v: any) => v.version)], [3, original, [3, 2, 1]]);
  assert.equal((await done(mcp, "get_fact", { path: STORY, version: 2 }))["content"], edited);
  assert.equal((await done(cli, "get_fact", { path: STORY, version: 2 }))["content"], edited, "a number given in the terminal");
});

test("export writes the approved versions back, keeping a copy of any file it replaces", async (t) => {
  const { http, data } = await startCore(t, { seed: withStories });
  await done(http, "import_facts");
  const original = read(data, STORY);
  const edited = original.replace("kind: job", "kind: project");
  await done(http, "save_fact", { path: STORY, content: edited, based_on: 1 });

  const folder = mkdtempSync(join(tmpdir(), "otium-facts-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const elsewhere = await done(http, "export_facts", { folder });
  assert.deepEqual([elsewhere["written"].length, elsewhere["backups"]], [4, []]);
  assert.equal(read(folder, STORY), edited);

  const back = await done(http, "export_facts");
  assert.deepEqual(back["written"], [STORY]);
  assert.equal(read(data, STORY), edited);
  assert.equal(readFileSync(back["backups"][0], "utf8"), original);
  assert.equal(readdirSync(join(data, "stories")).length, 5);
});

/** A tailor task over the example user data, with its facts imported before the work. */
async function tailoring(t: TestContext, cvScript: string) {
  const kit = await tailoringCore(t, { batch: 1, env: { AUTOPILOT_PROFILE: "", ...(cvScript ? { AUTOPILOT_CV_SCRIPT: cvScript } : {}) } });
  for (const folder of ["stories", "library", "config"]) cpSync(join(EXAMPLE, folder), join(kit.data, folder), { recursive: true });
  await kit.give("import_facts", {}, "dashboard");
  const task = (await kit.give("next_task"))["task"];
  const on = (command: string, input: Record<string, unknown> = {}) => kit.give(command, { task_id: task.id, ...input });
  await on("record_job_posting", { front_matter: { ...FRONT_MATTER, must_haves: ["Python experience"] } });
  return { ...kit, task, on };
}

test("a CV command reads the approved version, whatever the files say now", async (t) => {
  const { on, data, task } = await tailoring(t, new URL("./fixtures/echo-cv.mjs", import.meta.url).pathname);
  const approved = read(data, STORY);
  writeFileSync(join(data, STORY), "id: northwind\nconfirmed: true\nwhat_i_did: unapproved\n");
  rmSync(join(data, PROFILE_PATH));
  const ran = await on("run_cv", { command: "fit" });
  assert.equal(ran["exitCode"], 0, ran["stderr"]);
  assert.ok(ran["stdout"].startsWith(approved), ran["stdout"].slice(0, 200));
  assert.ok(!ran["stdout"].includes("unapproved"));
  assert.ok(existsSync(join(data, task.folder, "fit.md")), "what the command writes lands in the application folder");
});

test("the real fit check works from the approved version", async (t) => {
  const { on, data, task } = await tailoring(t, "");
  const ran = await on("run_cv", { command: "fit" });
  assert.equal(ran["exitCode"], 0, ran["stderr"]);
  assert.match(read(data, join(task.folder, "fit.md")), /## Must-haves/);
});
