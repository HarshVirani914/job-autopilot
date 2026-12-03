// The event log: one appended record per change, saying who made it, what changed and why.
// Owns writing and reading events. There is no way to edit one, here or in the database.

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

/** Who gives a command, or `pipeline` for what the orchestrator does itself. An agent is prefixed, so no client name can pass for the others. */
export type Who = "dashboard" | "cli" | "pipeline" | `agent:${string}`;

export const eventShape = z.strictObject({
  subject: z.strictObject({ kind: z.enum(["run", "job", "source", "fact", "document", "harness", "schedule", "artefacts"]), id: z.string() }),
  kind: z.string(),
  who: z.string(),
  reason: z.string(),
  change: z.strictObject({ from: z.string().nullable(), to: z.string() }),
  at: z.string(),
});
export type Event = z.infer<typeof eventShape>;

/** Appends one event; call it inside the transaction that makes the change. */
export function appendEvent(db: DatabaseSync, e: Event): void {
  db.prepare("INSERT INTO core_events (subject_kind, subject_id, kind, who, reason, change, at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    e.subject.kind,
    e.subject.id,
    e.kind,
    e.who,
    e.reason,
    JSON.stringify(e.change),
    e.at,
  );
}

const fromRow = (r: Record<string, string>): Event =>
  eventShape.parse({ subject: { kind: r["subject_kind"], id: r["subject_id"] }, kind: r["kind"], who: r["who"], reason: r["reason"], change: JSON.parse(r["change"] as string), at: r["at"] });

/** Every event, oldest first. */
export function allEvents(db: DatabaseSync): Event[] {
  return (db.prepare("SELECT * FROM core_events ORDER BY id").all() as Record<string, string>[]).map(fromRow);
}

/** A subject's events, oldest first. */
export function eventsOf(db: DatabaseSync, subject: Event["subject"]): Event[] {
  const rows = db.prepare("SELECT * FROM core_events WHERE subject_kind = ? AND subject_id = ? ORDER BY id").all(subject.kind, subject.id) as Record<string, string>[];
  return rows.map(fromRow);
}
