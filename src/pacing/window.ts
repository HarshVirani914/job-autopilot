// The run window and the night a moment belongs to, reckoned in the configured time
// zone. The night is named by the date its window opens: with 22:00 to 07:00, 01:30
// on the 16th is the night of the 15th, and 10:00 on the 16th, after the window
// closed, already counts for the coming night (the 16th). That is the rule the
// intake's send date uses (src/tailoring/intake.ts).

import type { PipelineConfig } from "./config.ts";

const DAY_SECONDS = 24 * 60 * 60;

export interface WindowView {
  enabled: boolean;
  timezone: string;
  start: number;
  end: number;
  open: boolean;
  /** The night the moment counts for (caps and site stops are per night). */
  night: string;
  /** When the window next opens; null while it is open. */
  opensAt: string | null;
  /** When the open window closes; null while it is closed. */
  closesAt: string | null;
}

export function windowAt(config: PipelineConfig, now: Date): WindowView {
  const { start, end, enabled } = config.runWindow;
  const local = localTime(now, config.timezone);
  const minute = Math.floor(local.seconds / 60);
  const open = start < end ? minute >= start && minute < end : minute >= start || minute < end;
  return {
    enabled,
    timezone: config.timezone,
    start,
    end,
    open,
    night: nightOf(config, now),
    opensAt: open ? null : nextLocal(now, config.timezone, start * 60).toISOString(),
    closesAt: open ? nextLocal(now, config.timezone, end * 60).toISOString() : null,
  };
}

/**
 * The date of the night `now` counts for: the local date, or the day before while a
 * window that wraps past midnight is still open from the evening before.
 */
export function nightOf(config: PipelineConfig, now: Date): string {
  const { start, end } = config.runWindow;
  const local = localTime(now, config.timezone);
  const minute = Math.floor(local.seconds / 60);
  if (start > end && minute < end) return addDays(local.date, -1);
  return local.date;
}

/**
 * The date of the latest window opening at or before `now` (local date of the window's
 * start time). Two moments with the same value lie between the same two openings: a
 * queued job approved in the morning review goes out once a later opening has passed
 * (issue #25), whatever the hour of the approval.
 */
export function openingOf(config: PipelineConfig, now: Date): string {
  const local = localTime(now, config.timezone);
  const minute = Math.floor(local.seconds / 60);
  return minute >= config.runWindow.start ? local.date : addDays(local.date, -1);
}

/** The next moment after `now` whose local time of day is `target` seconds after midnight. */
function nextLocal(now: Date, timezone: string, target: number): Date {
  const from = localTime(now, timezone).seconds;
  let delta = (((target - from) % DAY_SECONDS) + DAY_SECONDS) % DAY_SECONDS;
  if (delta === 0) delta = DAY_SECONDS;
  const guess = new Date(now.getTime() + delta * 1000);
  // A daylight-saving change in between moves the local clock; correct by the difference.
  let drift = target - localTime(guess, timezone).seconds;
  if (drift > DAY_SECONDS / 2) drift -= DAY_SECONDS;
  if (drift < -DAY_SECONDS / 2) drift += DAY_SECONDS;
  return new Date(guess.getTime() + drift * 1000);
}

function localTime(now: Date, timezone: string): { date: string; seconds: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? "00";
  return {
    date: `${part("year")}-${part("month")}-${part("day")}`,
    seconds: Number(part("hour")) * 3600 + Number(part("minute")) * 60 + Number(part("second")),
  };
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
