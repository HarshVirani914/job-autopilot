// The run's instructions for any agent harness. Hermes loads them as skills from
// hermes/skills; every other MCP client (Claude Code, Antigravity CLI, Codex, a desktop app) gets
// the same text from the pipeline server itself: the server's MCP instructions point at
// get_runbook, and get_runbook hands out the skill files with a short note on what the
// Hermes-only words mean elsewhere. So a night run by any agent is the same night, and the
// dashboard shows it, because every step is a pipeline tool call either way.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { errorMessage } from "../util/error.ts";

/** The repository's hermes/skills: run (otium-run) and apply, with apply's references. */
export const SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "hermes", "skills");

const SKILL_FOLDERS = { run: "otium-run", apply: "apply" } as const;

/** What the MCP initialize answer tells every client, before it calls anything. */
export const SERVER_INSTRUCTIONS = [
  "This server runs Otium's job-application pipeline, at any hour: it owns the run and its state.",
  "Before you start, resume or check a run, call get_runbook (skill run) and follow it step by step; it names the other parts to read (skill apply and its references).",
  "Every step is a call to this server's tools. Browse only with the browser tools of the second MCP server the user connected (Playwright through the pipeline's proxy); never write files or run commands for the run.",
  "Start a dry run unless the user asks for a live or real one in so many words.",
].join(" ");

/** How the Hermes words in the skills read in another harness. */
export const HARNESS_NOTE = `> **Read this first if you are not Hermes.** These instructions were written for Hermes
> Agent; they work in any agent that has this server's tools and the browser tools.
> - "Load the X skill" means call get_runbook with that skill (run or apply), and with
>   reference for apply's references/*.md.
> - "Delegate \`browser-1\` (or \`tailor-1\`, ...) with a brief" means: give the brief to a
>   subagent if your harness has them (each subagent needs this server's tools, and
>   \`browser-1\` the browser tools too). Without subagents, do the task yourself, one at a
>   time, in the order the section gives; the \`agent\` argument of next_application is
>   still \`browser-1\`.
> - Hermes retries model calls while the model endpoint is down; your harness may not, so when a tool
>   tells you to wait, wait with the tool it names instead of ending your turn.
> - Never ask the user a question during a run; they may be asleep.
`;

/** The skills get_runbook can hand out. */
export type RunbookSkill = keyof typeof SKILL_FOLDERS;

/** A skill's SKILL.md (or one of its references), with the harness note on top. */
export function runbook(skill: RunbookSkill, reference: string | null = null, dir = SKILLS_DIR): string {
  const folder = join(dir, SKILL_FOLDERS[skill]);
  if (reference !== null) {
    const name = reference.replace(/\.md$/, "");
    const refs = references(skill, dir);
    if (!refs.includes(name)) throw new RunbookError(`No reference ${reference} in skill ${skill}; there are: ${refs.join(", ") || "none"}.`);
    return readFileSync(join(folder, "references", `${name}.md`), "utf8");
  }
  const refs = references(skill, dir);
  const list = refs.length ? `\n\nReferences of this skill (get_runbook with skill ${skill} and reference): ${refs.join(", ")}.\n` : "";
  return `${HARNESS_NOTE}\n${readFileSync(join(folder, "SKILL.md"), "utf8")}${list}`;
}

function references(skill: RunbookSkill, dir: string): string[] {
  const refs = join(dir, SKILL_FOLDERS[skill], "references");
  if (!existsSync(refs)) return [];
  return readdirSync(refs)
    .filter((f) => f.endsWith(".md"))
    .map((f) => f.slice(0, -3))
    .sort();
}

/** An unknown skill or reference was asked for; reported to the agent as a tool error. */
export class RunbookError extends Error {
  override name = "RunbookError";
}

/** Registers get_runbook, which returns a skill file from `dir` with the harness note on top. */
export function registerRunbookTool(server: McpServer, dir = SKILLS_DIR): void {
  server.registerTool(
    "get_runbook",
    {
      title: "Get runbook",
      description:
        "How to run a night with these tools, for any agent: skill run is the whole run (start or resume, the phases, applying, the report), skill apply the judgement steps it refers to; reference reads one of apply's references (job-posting, company, cover-letter, library, review). Read skill run before start_run or resume_run.",
      inputSchema: { skill: z.enum(["run", "apply"]).default("run"), reference: z.string().nullable().default(null) },
    },
    ({ skill, reference }) => {
      try {
        return { content: [{ type: "text", text: runbook(skill, reference, dir) }] };
      } catch (error) {
        return { content: [{ type: "text", text: errorMessage(error) }], isError: true };
      }
    },
  );
}

type Handler = (...args: unknown[]) => unknown;

/**
 * Notes every tool call on `server` with the MCP client's own name (store.noteAgent), after
 * the call, so a start_run is noted on the run it started. Call after gateByRunWindow, so
 * refused calls count too: the agent is there even when the window is closed.
 */
export function noteCallingAgent(server: McpServer, note: (name: string) => void): void {
  const register = server.registerTool.bind(server) as unknown as (name: string, config: unknown, cb: Handler) => unknown;
  const patched = (name: string, config: unknown, cb: Handler): unknown =>
    register(name, config, async (...args: unknown[]) => {
      try {
        return await cb(...args);
      } finally {
        try {
          note(clientName(server));
        } catch {
          // Noting the agent must never fail a tool call.
        }
      }
    });
  (server as unknown as { registerTool: typeof patched }).registerTool = patched;
}

/** The client's name from the MCP initialize handshake, or "agent" when it gave none. */
export function clientName(server: McpServer): string {
  const name = server.server.getClientVersion()?.name?.trim();
  return name ? name.slice(0, 80) : "agent";
}