// Document staging in the current pipeline: which of a run's jobs may be staged, and what its
// draft says about it. The files themselves are staged by stage-files.ts.

import { dataPaths } from "../config/data-dir.ts";
import { StateError, type RunStore } from "../pipeline/store.ts";
import type { Language } from "./config.ts";
import { stageFiles, type Staging, type StagingConfig } from "./stage-files.ts";

export { readStaging, type StagedDocument, type Staging, type StagingConfig } from "./stage-files.ts";

export const defaultStagingConfig: StagingConfig = {
  configPath: dataPaths({}).documentsConfigPath,
  documentsDir: dataPaths({}).documentsDir,
  stagingDir: "runs/staging",
};

/** States in which a job's uploads may be staged: released for applying, or being applied to. */
const STAGEABLE = ["released", "applying", "needs-you"];

export async function stageDocuments(store: RunStore, config: StagingConfig & { dataDir: string }, jobId: string): Promise<Staging> {
  const run = store.lookup.runningIn("tailoring", "applying");
  const state = store.jobs.jobState(jobId);
  if (!state) throw new StateError(`Job ${jobId} is not in run ${run.id}.`);
  if (!STAGEABLE.includes(state)) {
    throw new StateError(`Job ${jobId} is ${state}; documents are staged only for a job released for applying (${STAGEABLE.join(", ")}).`);
  }
  const draft = store.drafts.draft(jobId);
  const fm = draft?.frontMatter;
  if (!draft || !fm) throw new StateError(`Job ${jobId} has no recorded draft to stage documents from.`);
  const language: Language = fm["cv_lang"] === "de" ? "de" : "en";
  const roleType = String(fm["role_type"] ?? "unknown");
  const coverLetter = fm["cover_letter"] !== false;
  return stageFiles(config, { jobId, app: draft.app, language, roleType, coverLetter });
}
