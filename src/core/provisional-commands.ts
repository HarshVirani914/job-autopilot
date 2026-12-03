// The library sentences agents proposed, as the user decides them: the list of those waiting,
// approval (edited or not) into the library, and rejection. Owns those three commands; only
// the user decides, and proposing belongs to the tailoring stage.

import { join } from "node:path";
import { z } from "zod";

import { loadProvisional, promote, reject } from "../cv/provisional.ts";
import { errorMessage } from "../util/error.ts";
import { changing, reading, type Command, type Places } from "./command.ts";
import { appendEvent } from "./events.ts";
import { userPaths } from "./facts.ts";
import { environmentOf } from "./preflight/preflight.ts";
import { Refusal } from "./refusal.ts";
import type { Change } from "./runs.ts";
import { Settings } from "../settings/store.ts";

function libraryDir(places: Places): string {
  const settings = Settings.open(places.dataDir);
  try {
    return join(userPaths(places.dataDir, environmentOf(places, settings)).dataDir, "library");
  } finally {
    settings.close();
  }
}

function refusing<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw new Refusal(errorMessage(error));
  }
}

const text = z.string().nullable();
const item = z.strictObject({
  id: z.string(),
  kind: z.string(),
  for_app: z.string(),
  story: text,
  en: text,
  de: text,
  sources: z.array(z.string()),
  critical: z.boolean(),
  proposed: text,
});

const decided = (c: Change, id: string, kind: string, to: string): void =>
  appendEvent(c.db, { subject: { kind: "fact", id: `library/${id}` }, kind, who: c.who, reason: c.reason, change: { from: "proposed", to }, at: c.at });

const itemId = z.string().trim().min(1).max(200).describe("The item's id, as list_provisional gives it.");
// The edited wording of one language; left out, the item keeps its own.
const edit = z.string().trim().min(1).max(5000).optional();

export const PROVISIONAL_COMMANDS: readonly Command[] = [
  reading({
    name: "list_provisional",
    title: "Proposed library text",
    description: "The library sentences agents proposed for one application each, waiting for the user's decision.",
    givenBy: "both",
    input: z.strictObject({}),
    output: z.strictObject({ items: z.array(item) }),
    handle: (_db, _input, places) => ({
      items: refusing(() => loadProvisional(libraryDir(places))).map((i) => ({
        id: i.id,
        kind: i.kind,
        for_app: i.for_app,
        story: i.story ?? null,
        en: i.en ?? null,
        de: i.de ?? null,
        sources: (i.sources ?? []).map(String),
        critical: i.critical === true,
        proposed: i.proposed ?? null,
      })),
    }),
  }),
  changing({
    name: "approve_provisional",
    title: "Approve library text",
    description: "Move a proposed sentence into your library as approved text, with your wording of it where you give one.",
    givenBy: "user",
    input: z.strictObject({ item_id: itemId, en: edit, de: edit }),
    output: z.strictObject({ file: z.string() }),
    before: (places) => libraryDir(places),
    // Inside the transaction: its write lock is the one a proposing agent holds.
    handle: (c, input, dir) => {
      const file = refusing(() => promote(dir, input.item_id, { en: input.en, de: input.de, date: c.at.slice(0, 10) }));
      decided(c, input.item_id, "provisional_approved", file);
      return { file };
    },
  }),
  changing({
    name: "reject_provisional",
    title: "Reject library text",
    description: "Drop a proposed sentence; it is never used again.",
    givenBy: "user",
    input: z.strictObject({ item_id: itemId }),
    output: z.strictObject({ item_id: z.string() }),
    before: (places) => libraryDir(places),
    handle: (c, input, dir) => {
      refusing(() => reject(dir, input.item_id));
      decided(c, input.item_id, "provisional_rejected", "rejected");
      return { item_id: input.item_id };
    },
  }),
];
