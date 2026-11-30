// Silent mode: when the user hears nothing (the switch, quiet hours that may wrap midnight, in the user's time
// zone), and the `otium quiet` command that edits pipeline.yml without losing its comments.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runQuiet } from "../src/cli/quiet.ts";
import { loadPipelineConfig } from "../src/pacing/config.ts";
import { isSilent } from "../src/review/quiet.ts";

function yml(text: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "autopilot-quiet-")), "pipeline.yml");
  writeFileSync(path, text);
  return path;
}

test("quiet hours that wrap midnight are read in the configured time zone", () => {
  const config = loadPipelineConfig(yml('timezone: Europe/Berlin\nnotifications:\n  quiet_hours:\n    enabled: true\n    start: "23:00"\n    end: "08:00"\n'));
  const at = (utc: string): boolean => isSilent(config, new Date(utc));
  assert.equal(at("2026-11-16T21:59:00.000Z"), false, "22:59 in Berlin");
  assert.equal(at("2026-11-16T22:00:00.000Z"), true, "23:00 in Berlin");
  assert.equal(at("2026-11-17T06:59:00.000Z"), true, "07:59 in Berlin");
  assert.equal(at("2026-11-17T07:00:00.000Z"), false, "08:00 in Berlin");
  assert.equal(at("2026-11-17T12:00:00.000Z"), false);
});

test("quiet hours inside one day, and the switch over everything", () => {
  const day = loadPipelineConfig(yml('timezone: UTC\nnotifications:\n  quiet_hours:\n    enabled: true\n    start: "13:00"\n    end: "15:00"\n'));
  assert.equal(isSilent(day, new Date("2026-11-16T13:00:00.000Z")), true);
  assert.equal(isSilent(day, new Date("2026-11-16T15:00:00.000Z")), false);
  const off = loadPipelineConfig(yml('notifications:\n  quiet_hours:\n    enabled: false\n    start: "00:00"\n    end: "23:59"\n'));
  assert.equal(isSilent(off, new Date("2026-11-16T12:00:00.000Z")), false, "hours that are off do nothing");
  assert.equal(isSilent(loadPipelineConfig(yml("notifications:\n  silent: true\n")), new Date("2026-11-16T12:00:00.000Z")), true);
  assert.equal(isSilent(loadPipelineConfig(yml("")), new Date("2026-11-16T12:00:00.000Z")), false, "notifications are on by default");
});

test("equal start and end hours are refused", () => {
  assert.throws(() => loadPipelineConfig(yml('notifications:\n  quiet_hours:\n    enabled: true\n    start: "08:00"\n    end: "08:00"\n')), /start and end must differ/);
});

test("otium quiet turns silence on and off and sets the hours, keeping the file's comments", () => {
  const path = yml("# my notes\ntimezone: Europe/Berlin # home\n");
  const said: string[] = [];
  const run = (...args: string[]): number => runQuiet(args, path, new Date("2026-11-16T12:00:00.000Z"), (l) => said.push(l), (l) => said.push(`ERR ${l}`));

  assert.equal(run("status"), 0);
  assert.equal(said.at(-1), "Notifications are on.");
  assert.equal(run("on"), 0);
  assert.equal(said.at(-1), "Silent mode is on.");
  assert.equal(loadPipelineConfig(path).notifications.silent, true);
  assert.equal(run("off"), 0);
  assert.equal(loadPipelineConfig(path).notifications.silent, false);

  assert.equal(run("hours", "23:00", "08:00"), 0);
  assert.deepEqual(loadPipelineConfig(path).notifications.quietHours, { enabled: true, start: 23 * 60, end: 8 * 60 });
  assert.equal(run("hours", "off"), 0);
  assert.equal(loadPipelineConfig(path).notifications.quietHours.enabled, false);

  assert.equal(run("hours", "8pm", "07:00"), 1);
  assert.match(said.at(-1) ?? "", /HH:MM/);
  assert.equal(run("hours"), 2);
  assert.equal(run("loud"), 2);
  const text = readFileSync(path, "utf8");
  assert.ok(text.includes("# my notes") && text.includes("# home"), "comments are kept");
});

test("otium quiet makes the file when there is none", () => {
  const path = join(mkdtempSync(join(tmpdir(), "autopilot-quiet-")), "data", "pipeline.yml");
  assert.equal(runQuiet(["on"], path, new Date(), () => {}, () => {}), 0);
  assert.equal(loadPipelineConfig(path).notifications.silent, true);
});
