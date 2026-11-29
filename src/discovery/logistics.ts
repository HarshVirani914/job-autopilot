// Reads the `logistics` block of the user's profile (profile/personal_profile.yml in the user data directory)
// into the values the hard filters need. The profile is read-only and owned by the
// user data directory; a missing or unanswered (null) value stops discovery with an
// error, the same way the fit gate stops.

import { readFileSync } from "node:fs";

import { parse } from "yaml";
import { errorMessage } from "../util/error.ts";

export const REMOTE_PREFERENCES = ["any", "remote", "hybrid", "onsite"] as const;
export type RemotePreference = (typeof REMOTE_PREFERENCES)[number];

export interface Logistics {
  /** Places reachable for daily on-site work without moving. */
  onsiteWithoutRelocation: string[];
  /** Places reachable for occasional office days (hybrid work). */
  reachableForOccasionalOfficeDays: string[];
  relocationWilling: boolean;
  remotePreference: RemotePreference;
  noticeDays: number;
  /** Day of the month from which the earliest start moves to the 1st of the next month. */
  monthEndCutoffDay: number;
  /** Last day the user can work as a student (end of the month in available_as_student_until). */
  studentUntil: Date;
}

export class LogisticsError extends Error {}

/** Reads the profile's logistics; throws LogisticsError when the profile is unreadable or a value is missing or null. */
export function loadLogistics(profilePath: string): Logistics {
  let doc: unknown;
  try {
    doc = parse(readFileSync(profilePath, "utf8"));
  } catch (error) {
    throw new LogisticsError(
      `Cannot read profile logistics from ${profilePath}: ${errorMessage(error)}`,
    );
  }
  const l = field(doc, "logistics");
  const studentUntil = field(l, "study_end", "available_as_student_until");
  const month = typeof studentUntil === "string" ? /(\d{4})-(\d{2})/.exec(studentUntil) : null;
  if (!month) throw new LogisticsError("logistics.study_end.available_as_student_until has no YYYY-MM date.");
  const remote = field(l, "remote_preference");
  if (!(REMOTE_PREFERENCES as readonly unknown[]).includes(remote)) {
    throw new LogisticsError(`logistics.remote_preference must be one of ${REMOTE_PREFERENCES.join(", ")}.`);
  }
  return {
    onsiteWithoutRelocation: strings(l, "onsite_without_relocation"),
    reachableForOccasionalOfficeDays: strings(l, "reachable_for_occasional_office_days"),
    relocationWilling: bool(l, "relocation", "willing"),
    remotePreference: remote as RemotePreference,
    noticeDays: num(l, "earliest_start", "notice_days"),
    monthEndCutoffDay: num(l, "earliest_start", "month_end_cutoff_day"),
    // Day 0 of the following month is the last day of the named month.
    studentUntil: new Date(Date.UTC(Number(month[1]), Number(month[2]), 0)),
  };
}

/**
 * The earliest start the user can give on `date`: `noticeDays` later, or the 1st of
 * the next month when the date is on or after the month-end cutoff day.
 */
export function earliestStart(l: Logistics, date: Date): Date {
  const day = startOfDay(date);
  if (day.getUTCDate() >= l.monthEndCutoffDay) {
    return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 1));
  }
  return new Date(day.getTime() + l.noticeDays * 86_400_000);
}

/** Midnight UTC of the given date. */
export function startOfDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function field(doc: unknown, ...path: string[]): unknown {
  let value = doc;
  for (const key of path) {
    value = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
  }
  if (value === undefined || value === null) {
    const name = path[0] === "logistics" ? path.join(".") : `logistics.${path.join(".")}`;
    throw new LogisticsError(`Profile field ${name} is not answered.`);
  }
  return value;
}

function strings(l: unknown, key: string): string[] {
  const value = field(l, key);
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new LogisticsError(`logistics.${key} must be a list of places.`);
  }
  return value;
}

function bool(l: unknown, ...path: string[]): boolean {
  const value = field(l, ...path);
  if (typeof value !== "boolean") throw new LogisticsError(`logistics.${path.join(".")} must be true or false.`);
  return value;
}

function num(l: unknown, ...path: string[]): number {
  const value = field(l, ...path);
  if (typeof value !== "number") throw new LogisticsError(`logistics.${path.join(".")} must be a number.`);
  return value;
}
