// Where the user's own data lives (ADR 0001). Everything personal, the profile, stories,
// library, selection config, applications and their tracker, sits in one user data
// directory, AUTOPILOT_DATA (default: user/ in the working directory, gitignored). Its
// layout is the same as a Resumes-style repository, so an existing one can be used as it
// is: AUTOPILOT_DATA=../Resumes.
//
// The older, narrower variables still win when set: AUTOPILOT_RESUMES (the data dir),
// AUTOPILOT_PROFILE and AUTOPILOT_TRACKER.

import { join } from "node:path";

export const DEFAULT_DATA_DIR = "user";

export type DataPaths = {
  /** The user data directory. */
  dataDir: string;
  /** profile/personal_profile.yml: facts, logistics and application_details. */
  profilePath: string;
  /** applications/tracker.yml: every application and its status. */
  trackerPath: string;
};

/** The user data paths the environment names, with the defaults under AUTOPILOT_DATA. */
export function dataPaths(env: Record<string, string | undefined>): DataPaths {
  const dataDir = env["AUTOPILOT_RESUMES"] || env["AUTOPILOT_DATA"] || DEFAULT_DATA_DIR;
  return {
    dataDir,
    profilePath: env["AUTOPILOT_PROFILE"] || join(dataDir, "profile", "personal_profile.yml"),
    trackerPath: env["AUTOPILOT_TRACKER"] || join(dataDir, "applications", "tracker.yml"),
  };
}
