// What the apply skill's Step 1 asks the user, answered without them (see the apply skill):
// the CV language follows the posting, a cover letter goes with every application
// whose form accepts one, the start date comes from the profile's rule, the send date
// is the run's night, and the contact person comes from the posting or the letter
// opens with a generic greeting.

import { earliestStart, type Logistics } from "../discovery/logistics.ts";

export interface Contact {
  name: string;
  last_name: string | null;
  gender: "f" | "m" | null;
}

export interface Intake {
  cvLang: "en" | "de";
  coverLetter: boolean;
  /** ISO date printed on the letter. */
  sendDate: string;
  /** ISO date the user can start, by the profile's earliest-start rule from the send date. */
  startDate: string;
  /** The contact person named in the posting; null means the letter greets generically. */
  contact: Contact | null;
}

/** A run started after midnight but before 07:00 in Germany still belongs to the evening before, the day it was begun by the user's own clock. */
const NIGHT_ENDS_AT_HOUR = 7;
const ZONE = "Europe/Berlin";

/**
 * The calendar day of the night a run started in, in Germany: the start's own date,
 * or the day before when the run started after midnight but before the window closed.
 */
export function nightOf(startedAt: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(startedAt));
  const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  const day = new Date(Date.UTC(part("year"), part("month") - 1, part("day")));
  if (part("hour") < NIGHT_ENDS_AT_HOUR) day.setUTCDate(day.getUTCDate() - 1);
  return isoDate(day);
}

export function intakeFor(opts: {
  runStartedAt: string;
  logistics: Logistics;
  postingLanguage: "en" | "de";
  coverLetter: boolean;
  contact: Contact | null;
}): Intake {
  const sendDate = nightOf(opts.runStartedAt);
  return {
    cvLang: opts.postingLanguage,
    coverLetter: opts.coverLetter,
    sendDate,
    startDate: isoDate(earliestStart(opts.logistics, new Date(`${sendDate}T00:00:00Z`))),
    contact: opts.contact,
  };
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}
