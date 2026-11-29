// The acceptance result record (issue #110, section 6): the night and the morning merge
// into one record, a failure anywhere fails it, and a kept result gets a safe file name.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import type { Criterion } from "../src/acceptance/check.ts";
import { mergeResult, readResult, resultFileName, writeResult, type ResultMeta } from "../src/acceptance/result.ts";

const meta: ResultMeta = { agent: "hermes", agentVersion: "0.23.1", model: "main-model", effort: null, commit: "abc1234", startedAt: "2026-11-26T15:22:12.000Z" };
const run = { live: true, usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } };
const c = (id: string, status: Criterion["status"]): Criterion => ({ id, name: id, status, detail: `${id} detail` });
const at = (iso: string) => new Date(iso);

describe("the result record", () => {
  test("it says who ran it, when, for how long and with what use, and keeps every criterion with its detail", () => {
    const r = mergeResult(null, meta, run, "night", [c("run", "pass"), c("hidden-submit", "skip")], at("2026-11-26T15:52:12.000Z"));
    assert.equal(r.agent, "hermes");
    assert.equal(r.model, "main-model");
    assert.equal(r.commit, "abc1234");
    assert.equal(r.durationSeconds, 1800);
    assert.deepEqual(r.usage, run.usage);
    assert.equal(r.passed, true, "a skipped criterion does not fail the run");
    assert.deepEqual(r.criteria.map((x) => [x.id, x.stage, x.detail]), [["run", "night", "run detail"], ["hidden-submit", "night", "hidden-submit detail"]]);
  });

  test("the morning adds its criteria and keeps the night's; running a stage again replaces only that stage's", () => {
    const night = mergeResult(null, meta, run, "night", [c("a", "pass"), c("b", "pass")], at("2026-11-26T15:50:00.000Z"));
    const morning = mergeResult(night, meta, run, "morning", [c("a", "pass"), c("morning-act", "pass")], at("2026-11-26T16:10:00.000Z"));
    assert.deepEqual(morning.criteria.map((x) => `${x.stage}:${x.id}`), ["night:a", "night:b", "morning:a", "morning:morning-act"]);
    const again = mergeResult(morning, meta, run, "morning", [c("a", "pass")], at("2026-11-26T16:11:00.000Z"));
    assert.deepEqual(again.criteria.map((x) => `${x.stage}:${x.id}`), ["night:a", "night:b", "morning:a"]);
    assert.equal(again.durationSeconds, 2928, "the duration runs to the latest stage");
  });

  test("a failure in any stage fails the record", () => {
    const night = mergeResult(null, meta, run, "night", [c("a", "fail")], at("2026-11-26T15:50:00.000Z"));
    assert.equal(night.passed, false);
    const morning = mergeResult(night, meta, run, "morning", [c("a", "pass")], at("2026-11-26T16:10:00.000Z"));
    assert.equal(morning.passed, false, "the night's failure stays");
  });

  test("it is written and read back, and a file that is not a result reads as none", () => {
    const dir = mkdtempSync(join(tmpdir(), "result-"));
    try {
      const path = join(dir, "sub/result.json");
      assert.equal(readResult(path), null);
      const r = mergeResult(null, meta, run, "night", [c("a", "pass")], at("2026-11-26T15:50:00.000Z"));
      writeResult(path, r);
      assert.deepEqual(readResult(path), r);
      writeResult(join(dir, "other.json"), { ...r, schema: 2 } as never);
      assert.equal(readResult(join(dir, "other.json")), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a kept result is named by date, agent and model, with nothing unsafe in the name", () => {
    const r = mergeResult(null, { ...meta, agent: "claude code", model: "claude/opus 5.5" }, run, "night", [], at("2026-11-26T15:50:00.000Z"));
    assert.equal(resultFileName(r), "2026-11-26-claude-code-claude-opus-5.5.json");
    assert.equal(resultFileName({ ...r, model: null }), "2026-11-26-claude-code-unknown.json");
  });
});
