// A sentence an agent proposed for one application: it waits for the user, who approves it into
// the library, edited or not, or rejects it.

import assert from "node:assert/strict";
import { cpSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { appendItem } from "../src/tailoring/provisional.ts";
import { tailoringCore } from "./core-tasks-kit.ts";

const ITEM = {
  id: "p-forklift",
  kind: "bullet",
  story: "northwind",
  en: "Forecast weekly demand for the warehouse team.",
  de: "Den Wochenbedarf für das Lagerteam vorhergesagt.",
  sources: ["stories/northwind.yml"],
};

// No stage proposes without a whole tailoring task, so the item is written as that stage writes it.
async function proposed(t: TestContext) {
  const kit = await tailoringCore(t, { batch: 1 });
  const library = join(kit.data, "library");
  cpSync(new URL("../examples/user-data/library", import.meta.url).pathname, library, { recursive: true });
  appendItem(join(library, "provisional.yml"), ITEM as never, { forApp: "applications/Acme_Intern", critical: true, proposed: "2026-12-03" });
  const file = (name: string) => readFileSync(join(library, name), "utf8");
  return { ...kit, file };
}

test("a proposed sentence is listed, and only the user approves it, as edited, into the library", async (t) => {
  const { give, file } = await proposed(t);
  const [item] = (await give("list_provisional", {}, "dashboard"))["items"];
  assert.deepEqual([item.id, item.for_app, item.critical, item.en], ["p-forklift", "applications/Acme_Intern", true, ITEM.en]);
  await assert.rejects(give("approve_provisional", { item_id: "p-forklift" }), { name: "Refusal" });
  const done = await give("approve_provisional", { item_id: "p-forklift", en: "Forecast demand for the warehouse." }, "dashboard");
  assert.match(done["file"], /^library\//);
  assert.match(file(done["file"].slice("library/".length)), /Forecast demand for the warehouse\./);
  assert.doesNotMatch(file("provisional.yml"), /p-forklift/);
  assert.deepEqual((await give("list_provisional", {}, "dashboard"))["items"], []);
});

test("a rejected sentence leaves the library, and one that is not waiting is refused", async (t) => {
  const { give, file } = await proposed(t);
  await give("reject_provisional", { item_id: "p-forklift" }, "dashboard");
  assert.doesNotMatch(file("provisional.yml"), /p-forklift/);
  await assert.rejects(give("reject_provisional", { item_id: "p-forklift" }, "dashboard"), /p-forklift/);
});
