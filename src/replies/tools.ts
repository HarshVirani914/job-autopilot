// The reply tools of the pipeline server (issue #28): classify_replies reads the
// dedicated mailbox and updates the tracker, get_replies lists what was read (the
// review UI's view, with the interview invites). Neither returns a mail's text.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { AccountsError } from "../accounts/vault.ts";
import { PipelineConfigError } from "../pacing/config.ts";
import { REPLY_CLASSES, StateError, type Reply, type RunStore } from "../pipeline/store.ts";
import { classifyReplies, REPLY_WINDOW_DAYS, type RepliesDeps } from "./replies.ts";

const replyShape = z.object({
  id: z.string(),
  receivedAt: z.string(),
  from: z.string(),
  class: z.enum(REPLY_CLASSES),
  runId: z.string().nullable(),
  jobId: z.string().nullable(),
  company: z.string().nullable(),
  role: z.string().nullable(),
  needsReview: z.boolean(),
  tracker: z.object({ status: z.enum(["set", "none", "failed"]), to: z.enum(["Rejected", "Interviewing"]).nullable(), error: z.string().nullable() }),
  screenshotDeleted: z.boolean(),
  at: z.string(),
});

export function registerReplyTools(server: McpServer, store: RunStore, deps: RepliesDeps): void {
  server.registerTool(
    "classify_replies",
    {
      title: "Classify employer replies",
      description: `Read the dedicated mailbox (Mailflare, read only) for replies to submitted applications and classify each as confirmation, rejection, interview-invite or other. A rejection sets the application's tracker status to Rejected and an interview invite to Interviewing, through the tracker script. A confirmation is matched to its application and deletes the application's saved confirmation screenshot. A confirmation for an application that went out without proof (flagged after its Submit click, sent by the user themselves, or left applying when a run ended) records it as submitted, by mail, and sets its tracker row to Submitted (listed in confirmed). Call it at the end of applying, after waiting a few minutes for the last confirmations, so jobs flagged only for missing proof leave the user's queue. A mail is opened only when it went to the account address (or the user's own address, when Mailflare allows it) after the earliest submission of the last ${REPLY_WINDOW_DAYS} days, comes from the application system's sender or from a domain carrying the company's name, and was not read before; it is never opened twice and its text is not returned. A reply that matches no single application, or reads as a rejection and an invite at once, is class other or unmatched with needsReview true: The user decides, nothing is written to the tracker. A tracker write that failed is tried again by the next call. Works at any hour and without a run, since replies come days later: call it in the morning and when the user asks.`,
      outputSchema: {
        opened: z.number().int(),
        replies: z.array(replyShape),
        retried: z.array(replyShape),
        unreadable: z.array(z.string()),
        confirmed: z.array(
          z.object({ runId: z.string(), jobId: z.string(), company: z.string(), tracker: z.enum(["set", "failed"]), error: z.string().nullable() }),
        ),
      },
    },
    () => guarded(async () => result({ ...(await classifyReplies(store, deps)) })),
  );

  server.registerTool(
    "get_replies",
    {
      title: "Employer replies",
      description:
        "The replies classify_replies has read, newest first, each with its class, the application it answers, and what was done to the tracker. interviewInvites are the interview invites, which the user must not miss; needsReview are the replies the user has to look at themselves. The review UI shows this.",
      inputSchema: { class: z.enum(REPLY_CLASSES).optional(), job_id: z.string().optional() },
      outputSchema: { replies: z.array(replyShape), interviewInvites: z.array(replyShape), needsReview: z.array(replyShape) },
      annotations: { readOnlyHint: true },
    },
    ({ class: kind, job_id }) =>
      guarded(async () => {
        const all = store.replies();
        const pick = (r: Reply): boolean => (!kind || r.class === kind) && (!job_id || r.jobId === job_id);
        return result({
          replies: all.filter(pick),
          interviewInvites: all.filter((r) => r.class === "interview-invite"),
          needsReview: all.filter((r) => r.needsReview),
        });
      }),
  );
}

function result(structuredContent: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent };
}

async function guarded(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof AccountsError || error instanceof StateError || error instanceof PipelineConfigError) {
      return { content: [{ type: "text", text: error.message }], isError: true };
    }
    // Anything else could carry mail content: say only that it failed, and log only the kind of error.
    console.error(`reply tool failed: ${error instanceof Error ? error.name : typeof error}`);
    return { content: [{ type: "text", text: "The reply tool failed unexpectedly." }], isError: true };
  }
}
