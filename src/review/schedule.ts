// The schedule: a launchd job that scripts/otium.sh writes, read here and set through the launcher. It
// starts a run at a time of day, every day or on the weekdays the user picks; it works at any hour, and
// starts the stack first when it is down (scripts/otium.sh nightly).

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ReviewError } from "./morning.ts";
import type { ControlConfig, RunMode } from "./control-config.ts";

export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Day = (typeof DAYS)[number];

export interface Schedule {
  /** HH:MM, local time. */
  time: string;
  mode: RunMode;
  /** The weekdays a run starts on; all seven for every day. */
  days: Day[];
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
  // launchd's Weekday: 1 is Monday ... 6 Saturday, 0 and 7 Sunday; no Weekday key means every day.
  const weekdays = [...text.matchAll(/<key>Weekday<\/key><integer>(\d+)<\/integer>/g)].map((m) => Number(m[1]) % 7);
  const days = weekdays.length === 0 ? [...DAYS] : DAYS.filter((_, i) => weekdays.includes((i + 1) % 7));
  return { time: `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`, mode: mode as RunMode, days };
}

/** Sets the run (`{time, mode, days?}`; days default to every day) or turns it off (`{off: true}`), through the launcher. */
export async function setSchedule(cfg: ControlConfig, body: Record<string, unknown>): Promise<{ schedule: Schedule | null; message: string }> {
  let args: string[];
  if (body["off"] === true) {
    args = ["schedule", "off"];
  } else {
    const { time, mode } = body;
    if (typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new ReviewError(400, "time is HH:MM.");
    if (mode !== "dry" && mode !== "live") throw new ReviewError(400, "mode is dry or live.");
    const days = body["days"] === undefined ? [...DAYS] : body["days"];
    if (!Array.isArray(days) || days.length === 0 || days.some((d) => !DAYS.includes(d as Day))) throw new ReviewError(400, "days is a list of mon, tue, wed, thu, fri, sat, sun.");
    const unique = DAYS.filter((d) => days.includes(d));
    args = ["schedule", time, mode, unique.length === DAYS.length ? "daily" : unique.join(",")];
  }
  const out = await cfg.launcher(args);
  if (out.status !== 0) throw new ReviewError(500, out.output.trim() || "The schedule could not be changed.");
  return { schedule: readSchedule(cfg.launchAgents), message: out.output.trim() };
}

/** The next moment the clock shows `time` (HH:MM, local) on one of `days`, today or later this week. */
export function nextOccurrence(time: string, now: Date, days: readonly Day[] = DAYS): Date {
  const [h, m] = time.split(":").map(Number) as [number, number];
  const at = new Date(now);
  at.setHours(h, m, 0, 0);
  for (let i = 0; i < 8; i++) {
    const name = DAYS[(at.getDay() + 6) % 7] as Day;
    if (at.getTime() > now.getTime() && days.includes(name)) return at;
    at.setDate(at.getDate() + 1);
  }
  return at;
}
