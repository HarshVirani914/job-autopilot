// The tracker: every application the user has made or the autopilot has queued, and its
// status, in otium.db in the user data directory. This file is the public entry; import the
// tracker from here, never from its parts:
//   entry.ts          what a row is (statuses, channels, normalising a loose record)
//   db.ts             the SQLite file, schema, transactions and row reads and writes
//   legacy-import.ts  the one-time import of the old applications/tracker.yml
//   folders.ts        the application folders on disk (archive, delete)
//   match.ts          finding rows by a query or by a discovered posting
//   store.ts          the Tracker class
//   transitions.ts    the string|null writes the gate, applying, replies and review call

export {
  CHANNELS, CLOSED_STATUSES, TRACKER_STATUSES,
  type Channel, type EntryUpdate, type TrackerEntry, type TrackerStatus,
} from "./entry.ts";
export { keyOf } from "./entry.ts";
export { recordByHand, recordFollowed, recordSubmitted, TrackerError, trackerDb, trackerEntries } from "./db.ts";
export { resolveApplicationFolder, type FolderFailure } from "./folders.ts";
export { matchEntries, sameCompany } from "./match.ts";
export { Tracker } from "./store.ts";
export {
  setStatus, writeApplication, writeQueued,
  type AutopilotStatus, type QueuedApplication, type ReplyStatus, type SetStatus,
} from "./transitions.ts";
