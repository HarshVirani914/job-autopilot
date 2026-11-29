// Keep going: a live run, a pause, the next run, until the user stops. The review UI's loop
// (src/review/loop.ts) is driven with a fixed clock, a store and a stub that "starts" the agent.

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { RunStore } from "../src/pipeline/store.ts";
import { readLoop, setLoop, tickLoop } from "../src/review/loop.ts";

function setup(window = false) {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-loop-"));
  const pipelinePath = join(dir, "pipeline.yml");
  writeFileSync(pipelinePath, `run_window:\n  enabled: ${window}\n`);
  const store = new RunStore(join(dir, "state.db"));
  let clock = new Date("2026-11-28T10:00:00.000Z");
  let started = 0;
  const tick = (random = 0) => tickLoop({ store, apply: null, dir, pipelinePath, now: () => clock, random: () => random, start: () => ++started });
  return { dir, store, tick, advance: (minutes: number) => void (clock = new Date(clock.getTime() + minutes * 60_000)), started: () => started };
}

test("on: a run starts at once; when it ends a random pause follows, then the next run", () => {
  const s = setup();
  setLoop(s.dir, { enabled: true, pauseMinMinutes: 30, pauseMaxMinutes: 90 }, new Date("2026-11-28T10:00:00.000Z"));
  s.tick();
  assert.equal(s.started(), 1);
  s.store.lifecycle.startRun(false); // the agent's run
  s.tick();
  assert.equal(s.started(), 1, "nothing while the run works");
  assert.equal(readLoop(s.dir).nextAt, null);
  s.store.lifecycle.stopRun("run window closed (22:00 to 07:00); unfinished jobs carry over to the next night");
  s.tick(0);
  const paused = readLoop(s.dir);
  assert.ok(paused.nextAt);
  s.advance(61);
  s.tick();
  assert.equal(s.started(), 2, "the next run starts when the pause is over (a stopped run is resumed)");
  s.store.close();
});

test("a pause is drawn between the minimum and the maximum and doubles after runs that applied to nothing", () => {
  const s = setup();
  setLoop(s.dir, { enabled: true, pauseMinMinutes: 30, pauseMaxMinutes: 90 }, new Date("2026-11-28T10:00:00.000Z"));
  s.tick();
  s.store.lifecycle.startRun(false);
  s.store.lifecycle.stopRun("run window closed (test)"); // ends the run without a submission
  s.tick(0.5);
  const first = readLoop(s.dir);
  assert.equal(first.emptyRuns, 1);
  assert.equal(Date.parse(first.nextAt ?? "") - Date.parse("2026-11-28T10:00:00.000Z"), 60 * 2 * 60_000, "30 to 90 minutes, 60 at the middle, doubled once");
  s.advance(60);
  s.tick();
  assert.equal(s.started(), 1, "not before the pause is over");
  s.store.close();
});

test("stopping the run from the dashboard turns the loop off", () => {
  const s = setup();
  setLoop(s.dir, { enabled: true }, new Date("2026-11-28T10:00:00.000Z"));
  s.tick();
  s.store.lifecycle.startRun(false);
  s.store.lifecycle.stopRun("stopped by the user from the review UI");
  s.tick();
  const state = readLoop(s.dir);
  assert.equal(state.enabled, false);
  assert.match(state.note ?? "", /You stopped the run/);
  s.advance(600);
  s.tick();
  assert.equal(s.started(), 1, "no run after the stop");
  s.store.close();
});

test("a run stopped for any reason but the window's closing turns the loop off with the reason", () => {
  const s = setup();
  setLoop(s.dir, { enabled: true }, new Date("2026-11-28T10:00:00.000Z"));
  s.tick();
  s.store.lifecycle.startRun(false);
  s.store.lifecycle.stopRun("a site warned: checkpoint on linkedin");
  s.tick();
  const state = readLoop(s.dir);
  assert.equal(state.enabled, false);
  assert.match(state.note ?? "", /checkpoint on linkedin/);
  s.advance(600);
  s.tick();
  assert.equal(s.started(), 1);
  s.store.close();
});

test("with the run window on and closed the loop waits for it to open", () => {
  const s = setup(true); // 22:00 to 07:00 Berlin; 10:00 UTC is 11:00 there
  setLoop(s.dir, { enabled: true }, new Date("2026-11-28T10:00:00.000Z"));
  s.tick();
  assert.equal(s.started(), 0);
  const state = readLoop(s.dir);
  assert.match(state.note ?? "", /run window/);
  assert.ok(Date.parse(state.nextAt ?? "") > Date.parse("2026-11-28T10:00:00.000Z"));
  s.store.close();
});

test("the pause range is checked", () => {
  const s = setup();
  assert.throws(() => setLoop(s.dir, { pauseMinMinutes: 90, pauseMaxMinutes: 30 }, new Date()), /shorter/);
  assert.throws(() => setLoop(s.dir, { pauseMinMinutes: 0 }, new Date()), /minutes from 1/);
  s.store.close();
});
