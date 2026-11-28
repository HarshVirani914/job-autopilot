// The agent's half of fit.md (apply skill, Step 3): `node cv/fit.mjs` writes the hard
// filters, a row per must-have and a proposed verdict, and leaves "Needs judgement
// (agent)" and "Final verdict" for the agent. The pipeline writes those two sections
// from the agent's rows; fit.mjs keeps them when it is run again.

import { readFileSync, writeFileSync } from "node:fs";

export const FIT_STATUSES = ["have", "partially", "missing"] as const;
export type FitStatus = (typeof FIT_STATUSES)[number];
export const VERDICTS = ["apply", "fix-first", "skip"] as const;
export type Verdict = (typeof VERDICTS)[number];

export class FitError extends Error {}

export interface Judgement {
  must: string;
  status: FitStatus;
  /** The story card field the decision rests on, for example stories/techstaunch.yml#what_i_did. */
  evidence?: string | undefined;
  note?: string | undefined;
}

export interface FitRow {
  must: string;
  /** The final status: the agent's judgement, or the script's when the agent gave none. */
  status: string;
  by: "script" | "agent";
  evidence: string | null;
}

export interface FitRecord {
  verdict: Verdict;
  reason: string;
  fixFirst: string | null;
  proposedVerdict: string | null;
  mustHaves: FitRow[];
  /** Must-haves whose final status is missing. */
  missing: string[];
}

const AGENT_SECTION = "## Needs judgement (agent)";

/** Reads the must-have rows fit.mjs wrote, merges the agent's judgements and rewrites the agent sections. */
export function recordFit(
  file: string,
  input: { judgements: Judgement[]; verdict: Verdict; reason: string; fixFirst: string | null },
): FitRecord {
  const text = readFileSync(file, "utf8");
  const cut = text.indexOf(AGENT_SECTION);
  if (cut === -1) throw new FitError(`fit.md has no "${AGENT_SECTION}" section; run fit again.`);
  const scriptRows = mustHaveRows(text);
  const byMust = new Map(input.judgements.map((j) => [j.must.trim(), j]));
  const unknown = [...byMust.keys()].filter((m) => !scriptRows.some((r) => r.must === m));
  if (unknown.length > 0) {
    throw new FitError(`Not a must-have row of fit.md: ${unknown.map((m) => JSON.stringify(m)).join(", ")}. Use the must-have text exactly as fit.md lists it.`);
  }
  const open = scriptRows.filter((r) => r.status === "needs judgement" && !byMust.has(r.must));
  if (open.length > 0) {
    throw new FitError(`Judge every "needs judgement" row first: ${open.map((r) => JSON.stringify(r.must)).join(", ")}.`);
  }
  if (input.verdict === "fix-first" && !input.fixFirst) throw new FitError("A fix-first verdict needs fix_first: what to fix.");

  const mustHaves: FitRow[] = scriptRows.map((r) => {
    const j = byMust.get(r.must);
    return j
      ? { must: r.must, status: j.status, by: "agent", evidence: j.evidence ?? null }
      : { must: r.must, status: r.status, by: "script", evidence: r.evidence };
  });
  const judged = input.judgements.map((j) => {
    const why = [j.evidence, j.note].filter((v) => v).join("; ");
    return `- ${j.must.trim()}: ${j.status}${why ? ` — ${why}` : ""}`;
  });
  const agent = [
    AGENT_SECTION,
    "",
    ...(judged.length > 0 ? judged : ["- none"]),
    "",
    "## Final verdict (agent, then the user)",
    "",
    `- Verdict: ${input.verdict}`,
    `- Reason (one line): ${input.reason}`,
    `- What to fix first (if "fix first"): ${input.fixFirst ?? ""}`.trimEnd(),
    "",
  ];
  writeFileSync(file, text.slice(0, cut) + agent.join("\n"), "utf8");
  return {
    verdict: input.verdict,
    reason: input.reason,
    fixFirst: input.fixFirst,
    proposedVerdict: proposedVerdict(text),
    mustHaves,
    missing: mustHaves.filter((r) => r.status === "missing").map((r) => r.must),
  };
}

/** The rows of the "## Must-haves" table: | Must-have | Status | Have | Missing | Evidence |. */
function mustHaveRows(text: string): { must: string; status: string; evidence: string | null }[] {
  const section = sectionOf(text, "## Must-haves");
  const rows: { must: string; status: string; evidence: string | null }[] = [];
  for (const line of section.split("\n")) {
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    if (cells.length < 2 || cells[0] === "Must-have" || /^-+$/.test(cells[0] ?? "")) continue;
    const evidence = cells[4];
    rows.push({ must: cells[0]!, status: cells[1]!, evidence: evidence && evidence !== "—" ? evidence : null });
  }
  return rows;
}

function proposedVerdict(text: string): string | null {
  const m = /\*\*([^*]+)\*\*/.exec(sectionOf(text, "## Proposed verdict"));
  return m ? m[1]!.trim() : null;
}

function sectionOf(text: string, heading: string): string {
  const start = text.indexOf(heading);
  if (start === -1) return "";
  const rest = text.slice(start + heading.length);
  const end = rest.search(/\n## /);
  return end === -1 ? rest : rest.slice(0, end);
}
