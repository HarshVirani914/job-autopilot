// Silent mode: when the user hears nothing (the switch, quiet hours that may wrap midnight, in the user's time
// zone), and the `otium quiet` command that changes the notification settings.

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runQuiet } from "../src/cli/quiet.ts";
import { loadPipelineConfig } from "../src/pacing/config.ts";
import { isSilent } from "../src/review/quiet.ts";
import { seeded } from "./settings-kit.ts";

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

test("otium quiet turns silence on and off and sets the hours", () => {
  const settings = seeded({ pipeline: "# my notes\ntimezone: Europe/Berlin # home\n" });
  const said: string[] = [];
  const run = (...args: string[]): number => runQuiet(args, settings, new Date("2026-11-16T12:00:00.000Z"), (l) => said.push(l), (l) => said.push(`ERR ${l}`));

  assert.equal(run("status"), 0);
  assert.equal(said.at(-1), "Notifications are on.");
  assert.equal(run("on"), 0);
  assert.equal(said.at(-1), "Silent mode is on.");
  assert.equal(loadPipelineConfig(settings).notifications.silent, true);
  assert.equal(run("off"), 0);
  assert.equal(loadPipelineConfig(settings).notifications.silent, false);

  assert.equal(run("hours", "23:00", "08:00"), 0);
  assert.deepEqual(loadPipelineConfig(settings).notifications.quietHours, { enabled: true, start: 23 * 60, end: 8 * 60 });
  assert.equal(run("hours", "off"), 0);
  assert.equal(loadPipelineConfig(settings).notifications.quietHours.enabled, false);

  assert.equal(run("hours", "8pm", "07:00"), 1);
  assert.match(said.at(-1) ?? "", /HH:MM/);
  assert.equal(run("hours"), 2);
  assert.equal(run("loud"), 2);
  assert.equal(loadPipelineConfig(settings).timezone, "Europe/Berlin", "the other settings stay");
  assert.ok(settings.history().every((h) => h.by === "cli" || h.by === "test"), "each change names who made it");
});

test("otium quiet works on settings nobody has set yet", () => {
  assert.equal(runQuiet(["on"], seeded(), new Date(), () => {}, () => {}), 0);
});
