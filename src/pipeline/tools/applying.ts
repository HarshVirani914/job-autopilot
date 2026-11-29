// The applying tools: stage documents, answer questions, apply, add a cover letter and route board jobs.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { configuredBatchSize, routesBoardJobs } from "../../discovery/discover.ts";
import { LANGUAGES } from "../../documents/config.ts";
import { stageDocuments } from "../../documents/staging.ts";
import { registerAnswerTools } from "../../answers/tools.ts";
import { held } from "../../applying/apply.ts";
import { registerApplyingTools, registerRouteTools } from "../../applying/tools.ts";
import { gateReasons } from "../../gate/gate.ts";
import { addCoverLetter } from "../../tailoring/tailor.ts";
import { StateError } from "../store.ts";
import { guardedAsync, result } from "./shared.ts";
import type { ToolDeps } from "./deps.ts";

const stagingOutput = {
  jobId: z.string(),
  folder: z.string(),
  language: z.enum(LANGUAGES),
  roleType: z.string(),
  documents: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      path: z.string(),
      from: z.enum(["documents", "application"]),
      source: z.string(),
      language: z.enum(LANGUAGES).nullable(),
      pages: z.number().int(),
      bytes: z.number().int(),
    }),
  ),
  skipped: z.array(z.object({ id: z.string(), reason: z.string() })),
  /** Curated documents left out (missing or unreadable). */
  warnings: z.array(z.string()).optional(),
  anlagen: z.object({ name: z.string(), path: z.string(), pages: z.number().int(), order: z.array(z.string()) }),
  letter: z
    .object({
      language: z.string(),
      salutation: z.string(),
      paragraphs: z.array(z.string()),
      closing: z.string(),
      signature: z.string(),
      text: z.string(),
    })
    .nullable(),
};

/** Registers the applying tools. */
export function registerApplyTools(server: McpServer, deps: ToolDeps): void {
  const { store, discovery, tailoring, answers, staging, applyingDeps } = deps;
  server.registerTool(
    "stage_documents",
    {
      title: "Stage documents",
      description:
        "For a released job (or one being applied to): copy its uploads into the job's own staging folder, the only files the browser gets. documents.yml decides which go with the job by its role type and CV language: the CV and cover letter the build wrote into its application folder, and curated copies from the documents folder (for example the transcript, the enrollment certificate for Werkstudent and internship roles, the dean's list certificate and the TechStaunch experience letter). Also writes one merged Anlagen PDF of every staged document in documents.yml's order, for a portal with a single upload slot, and returns the approved letter text for a portal with a text field (null when the job takes no letter). A path outside those two folders, through .. or a link, is refused and nothing is staged. Staging again replaces the job's folder.",
      inputSchema: { job_id: z.string().min(1) },
      outputSchema: stagingOutput,
    },
    ({ job_id }) =>
      guardedAsync(async () => result({ ...(await stageDocuments(store, { ...staging, dataDir: tailoring.dataDir }, job_id)) })),
  );

  registerAnswerTools(server, store, answers);
  registerApplyingTools(server, store, applyingDeps);

  server.registerTool(
    "add_cover_letter",
    {
      title: "Add a cover letter",
      description:
        "In phase applying, for the job you are applying to: the form wants a cover letter (an upload slot it will not go past, or a letter text field) but the job has none, because tailoring recorded that it takes no cover letter. Builds one from the user's library with the same cv commands as tailoring (select, check-truth, build, ats-check), then stages the documents again: upload the staging's cover letter, or type its letter text. ok false means a check failed or the letter needs text the user has not approved: flag the job with kind unknown-page and the reasons. Refused when the job already has a cover letter.",
      inputSchema: { agent: z.string().min(1), job_id: z.string().min(1) },
    },
    ({ agent, job_id }) =>
      guardedAsync(async () => {
        held(store, agent, job_id);
        const draft = store.drafts.draft(job_id);
        if (!draft) throw new StateError(`Job ${job_id} has no draft.`);
        const added = await addCoverLetter(store, tailoring, { jobId: job_id, draft }, gateReasons);
        if (!added.ok) return result({ ...added, staging: null });
        return result({ ...added, staging: await stageDocuments(store, applyingDeps.staging, job_id) });
      }),
  );
  registerRouteTools(server, store, applyingDeps, () => ({ limit: configuredBatchSize(discovery), routing: routesBoardJobs(discovery) }));
}