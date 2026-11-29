// Applications rotate across portals: the next job handed out is on another portal than the
// last one's when one is waiting, so a board does not see applications from one account in a
// row. The score order holds within each portal. Seeded through the database because no tool
// can place jobs of several boards in a run without playing a discovery.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { RunStore } from "../src/pipeline/store.ts";

test("the next job is on another portal than the last one, best score first within a portal", () => {
  const file = join(mkdtempSync(join(tmpdir(), "autopilot-rotation-")), "state.db");
  const store = new RunStore(file);
  const run = store.lifecycle.startRun(true);
  store.close();
  const db = new DatabaseSync(file);
  const now = "2026-11-28T10:00:00.000Z";
  db.prepare("UPDATE runs SET phase = 'applying' WHERE id = ?").run(run.id);
  const seed = [
    ["a-li-1", "linkedin", 0.95],
    ["a-li-2", "linkedin", 0.9],
    ["b-xing-1", "xing", 0.8],
    ["c-gh-1", "greenhouse", 0.7],
  ] as const;
  for (const [id, source, score] of seed) {
    db.prepare("INSERT INTO postings (id, source, source_id, company, title, location, description, apply_url, content_hash, first_seen, last_seen) VALUES (?, ?, ?, 'C', 'T', 'L', 'D', ?, 'h', ?, ?)").run(id, source, id, `https://x/${id}`, now, now);
    db.prepare("INSERT INTO jobs (run_id, job_id, state, updated_at, score) VALUES (?, ?, 'released', ?, ?)").run(run.id, id, now, score);
  }
  db.close();
  const again = new RunStore(file);
  try {
    const order: string[] = [];
    for (let i = 0; i < 4; i++) {
      const claimed = again.applications.claimApplication(`agent-${i}`, () => ({ system: "x", applyUrl: "u" }));
      assert.ok(claimed);
      order.push(claimed.jobId);
      again.jobs.moveJob(claimed.jobId, "submitted");
    }
    assert.deepEqual(order, ["a-li-1", "b-xing-1", "a-li-2", "c-gh-1"]);
  } finally {
    again.close();
  }
});
