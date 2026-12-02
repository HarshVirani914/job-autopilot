// Preflight check: the tracker opens, so that an application can be recorded the moment it is
// sent. Owns nothing but the check.

import { Tracker } from "../../tracker/tracker.ts";
import type { Check } from "./check.ts";

export const tracker: Check = {
  name: "tracker",
  required: true,
  fix: "Repair or move aside the file the message names (otium.db or tracker.yml in the user data directory).",
  run: ({ paths }) => Tracker.use(paths.dataDir, () => undefined),
};
