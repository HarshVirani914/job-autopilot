// Where the user's own data lives (ADR 0001). Everything personal sits in one user data
// directory, AUTOPILOT_DATA (default: user/ in the working directory, gitignored): the
// profile, stories, library, selection config, applications and their tracker, the
// approved screening answers, the documents to upload with their rules, and the
// pipeline settings (pipeline.yml). Its layout
// is that of the author's earlier Resumes repository, so such a repository can be used as it is.
// examples/user-data is a complete one to start from.
//
// The narrower variables still win when set: AUTOPILOT_RESUMES (the data dir, its older
// name), AUTOPILOT_PROFILE, AUTOPILOT_TRACKER, AUTOPILOT_ANSWERS,
// AUTOPILOT_DOCUMENTS_CONFIG, AUTOPILOT_DOCUMENTS and AUTOPILOT_PIPELINE.

import { join } from "node:path";

export const DEFAULT_DATA_DIR = "user";

export type DataPaths = {
  /** The user data directory. */
  dataDir: string;
  /** profile/personal_profile.yml: facts, logistics and application_details. */
  profilePath: string;
  /** applications/tracker.yml: every application and its status. */
  trackerPath: string;
  /** answers.yml: the user's approved answers to screening questions. */
  answersPath: string;
  /** documents.yml: which documents go with each application. */
  documentsConfigPath: string;
  /** documents/: the curated copies of certificates and transcripts to upload. */
  documentsDir: string;
  /** pipeline.yml: run window, per-site caps, pacing and the account address. */
  pipelinePath: string;
};

/** The user data paths the environment names, with the defaults under AUTOPILOT_DATA. */
export function dataPaths(env: Record<string, string | undefined>): DataPaths {
  const dataDir = env["AUTOPILOT_RESUMES"] || env["AUTOPILOT_DATA"] || DEFAULT_DATA_DIR;
  return {
    dataDir,
    profilePath: env["AUTOPILOT_PROFILE"] || join(dataDir, "profile", "personal_profile.yml"),
    trackerPath: env["AUTOPILOT_TRACKER"] || join(dataDir, "applications", "tracker.yml"),
    answersPath: env["AUTOPILOT_ANSWERS"] || join(dataDir, "answers.yml"),
    documentsConfigPath: env["AUTOPILOT_DOCUMENTS_CONFIG"] || join(dataDir, "documents.yml"),
    documentsDir: env["AUTOPILOT_DOCUMENTS"] || join(dataDir, "documents"),
    pipelinePath: env["AUTOPILOT_PIPELINE"] || join(dataDir, "pipeline.yml"),
  };
}
