// Export: one command that writes the ledger, the events and the tracker to a folder, the
// same on every surface, with no secret in any file.

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { Tracker } from "../src/tracker/tracker.ts";
import { startCore } from "./core-kit.ts";

const FILES = ["ledger.json", "ledger.csv", "events.json", "events.csv", "tracker.json", "tracker.csv"];

async function exporting(t: TestContext) {
  const out = mkdtempSync(join(tmpdir(), "otium-export-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const kit = await startCore(t, { env: { AUTOPILOT_MODEL_KEY: "sk-very-secret-model-key" } });
  const give = async (command: string, input: Record<string, unknown> = {}) => {
    const answer = await kit.mcp.give(command, input);
    assert.equal(answer.refused, null, `${command}: ${answer.refused}`);
    return answer.data as Record<string, any>;
  };
  await give("add_application", { company: "Acme, \"Quoted\" GmbH", role: "ML Intern", reason: "applied\non their site" });
  await give("add_application", { company: "=HYPERLINK(1)", role: "Data Student" });
  return { ...kit, give, out };
}

const json = (folder: string, name: string): any[] => JSON.parse(readFileSync(join(folder, name), "utf8")) as any[];

test("the export holds every ledger entry, event and tracker row as JSON and CSV", async (t) => {
  const { give, out, data } = await exporting(t);
  const folder = join(out, "mine");
  const done = await give("export_data", { folder });
  assert.deepEqual(readdirSync(folder).sort(), [...FILES].sort());
  assert.deepEqual([done["folder"], done["files"], done["ledger"], done["tracker"]], [folder, FILES, 2, 2]);
  const ledger = (await give("list_ledger"))["jobs"];
  assert.deepEqual(json(folder, "ledger.json"), ledger);
  const events = json(folder, "events.json");
  assert.equal(events.length, done["events"]);
  for (const job of ledger) {
    for (const e of (await give("list_ledger", { job_id: job.id }))["events"]) assert.ok(events.some((x) => JSON.stringify(x) === JSON.stringify(e)), e.kind);
  }
  assert.deepEqual(json(folder, "tracker.json"), Tracker.use(data, (tracker) => tracker.list({ all: true })));
  const csv = readFileSync(join(folder, "ledger.csv"), "utf8");
  assert.match(csv, /^id,company,role,url,status,channel,followUp,deadline,contacts,notes,addedAt,updatedAt,origins\r\n/);
  assert.ok(csv.includes('"Acme, ""Quoted"" GmbH"'), csv);
  assert.ok(csv.includes("'=HYPERLINK(1)"), "no cell a spreadsheet would run");
  assert.ok(readFileSync(join(folder, "events.csv"), "utf8").includes('"applied\non their site"'));
});

test("the export is the same command on the dashboard and the CLI, and writes no secret", async (t) => {
  const { http, cli, out, pipeline } = await exporting(t);
  for (const surface of [http, cli]) {
    const folder = join(out, surface.name);
    const answer = await surface.give("export_data", { folder });
    assert.equal(answer.refused, null, `${surface.name}: ${answer.refused}`);
    for (const file of FILES) {
      const text = readFileSync(join(folder, file), "utf8");
      assert.ok(!text.includes("sk-very-secret-model-key") && !text.includes(pipeline.token), `${surface.name} ${file}`);
    }
  }
});

test("without a folder it goes under exports, and a folder with files in it is refused", async (t) => {
  const { mcp, give, out, data } = await exporting(t);
  const done = await give("export_data");
  assert.ok((done["folder"] as string).startsWith(join(data, "exports")), done["folder"]);
  writeFileSync(join(out, "ledger.json"), "mine");
  assert.match((await mcp.give("export_data", { folder: out })).refused ?? "", /is not empty/);
  assert.match((await mcp.give("export_data", { folder: "here" })).refused ?? "", /absolute path/);
  assert.equal(readFileSync(join(out, "ledger.json"), "utf8"), "mine");
});
