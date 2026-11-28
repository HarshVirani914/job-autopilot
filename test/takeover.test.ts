// A later run takes a job over from an earlier one in three places (a needs-you job carried
// on, an approved job released, a handed-back job). They share one list of what comes along
// (TAKEN_OVER in store.ts). This test keeps that list whole: every table keyed by run and job
// is either taken over or named in NOT_TAKEN_OVER with a reason, so a table added later makes
// this fail until someone decides, instead of one takeover quietly lacking it.

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { NOT_TAKEN_OVER, RunStore, TAKEN_OVER } from "../src/pipeline/store.ts";

test("every table keyed by run and job is taken over by a later run or has a reason it is not", () => {
  const file = join(mkdtempSync(join(tmpdir(), "autopilot-takeover-")), "state.db");
  new RunStore(file).close();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = (
      db
        .prepare(
          `SELECT m.name AS name FROM sqlite_master m
           WHERE m.type = 'table'
             AND EXISTS (SELECT 1 FROM pragma_table_info(m.name) WHERE name = 'run_id')
             AND EXISTS (SELECT 1 FROM pragma_table_info(m.name) WHERE name = 'job_id')
           ORDER BY m.name`,
        )
        .all() as { name: string }[]
    ).map((t) => t.name);

    const decided = new Set([...Object.keys(TAKEN_OVER), ...Object.keys(NOT_TAKEN_OVER)]);
    assert.deepEqual(
      tables.filter((t) => !decided.has(t)),
      [],
      "a table keyed by run and job is in neither TAKEN_OVER nor NOT_TAKEN_OVER (src/pipeline/store.ts): decide whether a later run needs it",
    );
    assert.deepEqual(
      Object.keys(TAKEN_OVER).filter((t) => Object.hasOwn(NOT_TAKEN_OVER, t)),
      [],
      "a table is in both lists",
    );
    assert.deepEqual(
      [...decided].filter((t) => !tables.includes(t)),
      [],
      "a listed table no longer exists (or lost its run_id or job_id column)",
    );
    for (const [table, spec] of Object.entries(TAKEN_OVER)) {
      const columns = (db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((c) => c.name);
      assert.deepEqual(
        spec.skip.filter((c) => !columns.includes(c)),
        [],
        `${table}: a column left behind does not exist`,
      );
    }
  } finally {
    db.close();
  }
});
