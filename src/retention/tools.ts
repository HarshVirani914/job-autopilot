// The retention tool of the pipeline server (issue #29): run_retention deletes what the
// spec's retention rule says is due. The server also runs it when a run starts and
// right after each submission (applying/apply.ts), so nothing depends on an agent calling it.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { RunStore } from "../pipeline/store.ts";
import { RETENTION_DAYS, RETENTION_KINDS, runRetention, type RetentionConfig } from "./retention.ts";

export function registerRetentionTools(server: McpServer, store: RunStore, config: RetentionConfig, now: () => Date): void {
  server.registerTool(
    "run_retention",
    {
      title: "Retention cleanup",
      description: `Delete what the retention rule says is due, and report what was deleted. Deleted: step screenshots and staged uploads of finished applications (submitted or skipped), and every step screenshot, staged upload and agent log older than ${RETENTION_DAYS} days; failed drafts (the job's Resumes application folder) and the scraped postings of jobs that were never selected, once ${RETENTION_DAYS} days old. Never deleted: the sent CV and cover letter, the confirmation page, and a confirmation screenshot (classify_replies deletes that one once its confirmation mail is matched). Deletes only inside the proof, staging, agent log and Resumes applications folders. The server runs this when a run starts and after every submission; call it for a manual sweep. Works at any hour and without a run.`,
      outputSchema: {
        cutoff: z.string(),
        days: z.number().int(),
        deleted: z.array(z.object({ kind: z.enum(RETENTION_KINDS), path: z.string() })),
        counts: z.record(z.enum(RETENTION_KINDS), z.number().int()),
      },
    },
    () => {
      const structuredContent: Record<string, unknown> = { ...runRetention(store, config, now()) };
      return { content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }], structuredContent };
    },
  );
}
