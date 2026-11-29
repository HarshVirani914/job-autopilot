// The daily schedule: a launchd job that scripts/otium.sh writes, read here and set through the launcher.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ReviewError } from "./morning.ts";
import type { ControlConfig, RunMode } from "./control-config.ts";

export interface Schedule {
  /** HH:MM, local time. */
  time: string;
  mode: RunMode;
}

const SCHEDULE_LABEL = "dev.otium.nightly";

export function readSchedule(launchAgents: string): Schedule | null {
  const file = join(launchAgents, `${SCHEDULE_LABEL}.plist`);
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8");
  const hour = /<key>Hour<\/key><integer>(\d+)<\/integer>/.exec(text)?.[1];
  const minute = /<key>Minute<\/key><integer>(\d+)<\/integer>/.exec(text)?.[1];
  const mode = /<string>nightly<\/string><string>(dry|live)<\/string>/.exec(text)?.[1];
  if (hour === undefined || minute === undefined || !mode) return null;
  return { time: `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`, mode: mode as RunMode };
}

/** Sets the daily run (`{time, mode}`) or turns it off (`{off: true}`), through the launcher. */
export async function setSchedule(cfg: ControlConfig, body: Record<string, unknown>): Promise<{ schedule: Schedule | null; message: string }> {
  let args: string[];
  if (body["off"] === true) {
    args = ["schedule", "off"];
  } else {
    const { time, mode } = body;
    if (typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new ReviewError(400, "time is HH:MM.");
    if (mode !== "dry" && mode !== "live") throw new ReviewError(400, "mode is dry or live.");
    args = ["schedule", time, mode];
  }
  const out = await cfg.launcher(args);
  if (out.status !== 0) throw new ReviewError(500, out.output.trim() || "The schedule could not be changed.");
  return { schedule: readSchedule(cfg.launchAgents), message: out.output.trim() };
}

/** The next moment the clock shows `time` (HH:MM, local), today or tomorrow. */
export function nextOccurrence(time: string, now: Date): Date {
  const [h, m] = time.split(":").map(Number) as [number, number];
  const at = new Date(now);
  at.setHours(h, m, 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at;
}
