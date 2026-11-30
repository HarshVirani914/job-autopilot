// Keep going: a live run, a pause, the next run, until the user stops. The review UI's loop
// (src/review/loop.ts) is driven with a fixed clock, a store and a stub that "starts" the agent.

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { RunStore } from "../src/pipeline/store.ts";
import { readLoop, setLoop, tickLoop } from "../src/review/loop.ts";

/** Ends the run the agent had: every phase done, so it finished. */
function finishRun(store: RunStore): void {
  for (let run = store.latestRun(); run?.status === "running"; run = store.latestRun()) store.lifecycle.completePhase(run.phase);
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-loop-"));
  const pipelinePath = join(dir, "pipeline.yml");
  writeFileSync(pipelinePath, "");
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
  finishRun(s.store);
  s.tick(0);
  const paused = readLoop(s.dir);
  assert.ok(paused.nextAt);
  s.advance(61);
  s.tick();
  assert.equal(s.started(), 2, "the next run starts when the pause is over");
  s.store.close();
});

test("a pause is drawn between the minimum and the maximum and doubles after runs that applied to nothing", () => {
  const s = setup();
  setLoop(s.dir, { enabled: true, pauseMinMinutes: 30, pauseMaxMinutes: 90 }, new Date("2026-11-28T10:00:00.000Z"));
  s.tick();
  s.store.lifecycle.startRun(false);
  finishRun(s.store); // ends the run without a submission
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

test("the loop starts a run at any hour: nothing waits for a window", () => {
  const s = setup();
  setLoop(s.dir, { enabled: true }, new Date("2026-11-28T10:00:00.000Z")); // 11:00 in Berlin
  s.tick();
  assert.equal(s.started(), 1);
  s.store.close();
});

test("a run stopped by anything but a finish stops the loop", () => {
  const s = setup();
  setLoop(s.dir, { enabled: true }, new Date("2026-11-28T10:00:00.000Z"));
  s.tick();
  s.store.lifecycle.startRun(false);
  s.store.lifecycle.stopRun("the model endpoint went away");
  s.tick();
  assert.equal(readLoop(s.dir).enabled, false);
  assert.match(readLoop(s.dir).note ?? "", /the model endpoint went away/);
  s.store.close();
});

test("the pause range is checked", () => {
  const s = setup();
  assert.throws(() => setLoop(s.dir, { pauseMinMinutes: 90, pauseMaxMinutes: 30 }, new Date()), /shorter/);
  assert.throws(() => setLoop(s.dir, { pauseMinMinutes: 0 }, new Date()), /minutes from 1/);
  s.store.close();
});
