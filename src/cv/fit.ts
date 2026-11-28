// The fit check: compares job_posting.md with the profile's logistics and the fact
// base, writes applications/{app}/fit.md and proposes a verdict. It settles what can be
// checked; must-haves it cannot classify are listed under "Needs judgement" for the
// agent, with story cards as evidence.
//
// Ported from the owner's Resumes repository (cv/fit.mjs, MIT; see README). The
// owner-specific wording became profile fields (logistics.current_location,
// excluded_role_types, permit_full_days_per_year).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { CvData } from "./data.ts";
import { availableUntil, earliestStart, isoDate, languageFit, locationCase, parseDate, readJobPosting, type LocationCase } from "./jd.ts";
import type { JobPosting } from "./types.ts";

export interface FitRow {
  area: string;
  status: string;
  detail: string;
}

export interface MustRow {
  must: string;
  status: "have" | "partially" | "missing" | "needs judgement" | "preference";
  have: string[];
  missing: string[];
  evidence: string[];
}

export interface Fit {
  jd: JobPosting;
  rows: FitRow[];
  mustRows: MustRow[];
  verdict: "apply" | "skip" | "fix first";
  reason: string;
  start: Date;
  loc: LocationCase;
}

/** Wording that marks a wish, not a requirement: never a gap, never "fix first". */
export const PREFERENCE = /\b(ideally|idealerweise|preferably|vorzugsweise|wünschenswert|von vorteil|(is|are|ist|sind) (a|ein) plus|ein plus|nice to have|bonus|optional)\b/i;

export function assessFit(data: CvData, appDir: string, today = isoDate(new Date())): Fit {
  const jd = readJobPosting(appDir);
  const L = data.profile().logistics ?? {};
  const rows: FitRow[] = [];
  const add = (area: string, status: string, detail: string): void => {
    rows.push({ area, status, detail });
  };
  const from = L.current_location ? ` from ${L.current_location}` : "";

  // Location and work mode
  const loc = locationCase(data, jd.city, jd.work_mode);
  if (loc === "remote") add("Location", "compatible", `Remote role${L.current_location ? `; you work${from}` : ""}.`);
  else if (loc === "commute") add("Location", "compatible", `${jd.work_mode} in ${jd.city}: commutable${from}.`);
  else if (loc === "relocate") add("Location", "compatible with plan", `${jd.work_mode} in ${jd.city}: needs a move (commute_cities in config/selection.yml lists what is commutable).`);
  else add("Location", "unknown", "City or work mode not stated in the JD. Ask or check the posting.");

  // Start date: the user's answer; the profile rule is only a fallback estimate.
  const sendDate = jd.send_date ?? today;
  const start = jd.start_date ? parseDate(jd.start_date) : earliestStart(data, sendDate);
  let startStatus = jd.start_date ? "compatible" : "unknown";
  let startDetail = jd.start_date ? `You can start ${jd.start_date}.` : `No start date from the user yet (estimate ${isoDate(start)}): ask.`;
  if (jd.start && /^\d{4}-\d{2}/.test(jd.start) && parseDate(jd.start.slice(0, 10)) < start) {
    startStatus = "partially";
    startDetail += ` JD wants ${jd.start}, earlier than that.`;
  } else if (jd.start) startDetail += ` JD start: ${jd.start}.`;
  add("Start", startStatus, startDetail);

  // Duration against the end of studies (students only)
  const until = availableUntil(data);
  if (until) {
    if (jd.duration_months) {
      const begin = jd.start && /^\d{4}-\d{2}/.test(jd.start) && parseDate(jd.start.slice(0, 10)) > start ? parseDate(jd.start.slice(0, 10)) : start;
      const end = new Date(Date.UTC(begin.getUTCFullYear(), begin.getUTCMonth() + jd.duration_months, begin.getUTCDate()));
      if (end <= until) add("Duration", "compatible", `${jd.duration_months} months ends ${isoDate(end)}, before the student period ends (${isoDate(until)}).`);
      else add("Duration", "partially", `${jd.duration_months} months ends ${isoDate(end)}, after ${isoDate(until)}. Works only if it can turn into a full-time role after graduation.`);
    } else add("Duration", "unknown", `Not stated. Available as a student until ${isoDate(until)}.`);
  }

  // Hours (students: a semester limit and a limit in breaks)
  const hours = L.weekly_hours;
  if (hours) {
    if (jd.hours_per_week == null) add("Hours", "unknown", `Not stated. You: ${hours.semester} h/week in the semester, ${hours.breaks} in breaks.`);
    else if (jd.role_type === "werkstudent" && jd.hours_per_week > hours.semester) {
      add("Hours", "not compatible", `${jd.hours_per_week} h/week asked; max ${hours.semester} h during the semester.`);
    } else if (jd.hours_per_week > hours.breaks) add("Hours", "not compatible", `${jd.hours_per_week} h/week > ${hours.breaks}.`);
    else add("Hours", "compatible", `${jd.hours_per_week} h/week.`);
    const days = L.permit_full_days_per_year;
    if (days && ["internship", "full-time"].includes(jd.role_type) && (jd.hours_per_week ?? 40) > hours.semester && (jd.duration_months ?? 0) > 6) {
      add("Work permit", "check", `Full-time for ${jd.duration_months} months may exceed the permit's ${days} full days per year. Check whether the internship is mandatory or how days are counted.`);
    }
  }

  // Languages
  const de = languageFit(data, jd.german_required, "german");
  if (jd.german_required === "unknown" && jd.posting_language === "de") {
    const level = data.profile().languages?.find((l) => l.language.toLowerCase() === "german")?.cefr ?? "none";
    de.ok = false;
    de.note = `German-language posting, level not stated; you have ${level}: expect German at work`;
  }
  const en = languageFit(data, jd.english_required, "english");
  add("German", de.ok ? "compatible" : "partially", de.note);
  add("English", en.ok ? "compatible" : "partially", en.note);

  // Role type
  const excluded = L.excluded_role_types ?? {};
  const own = excluded[jd.role_type];
  const roleNote: [string, string] =
    own !== undefined
      ? ["not compatible", own || `You do not take ${jd.role_type} roles.`]
      : jd.role_type === "freelance"
        ? ["partially", "Freelance role; check the scope."]
        : jd.role_type === "unknown"
          ? ["unknown", "Role type not stated."]
          : ["compatible", `${jd.role_type}.`];
  add("Role type", ...roleNote);
  // A mandatory internship is open only to students whose study regulations require one.
  if (jd.role_type === "internship" && jd.internship_kind === "mandatory" && L.mandatory_internship === false) {
    add("Internship kind", "not compatible", "Only a mandatory internship is offered, and your degree requires none, so only a voluntary one is possible.");
  }

  // Must-haves
  const factText = data.factBaseText();
  const skills = data.skillInventory().map((s) => s.toLowerCase());
  const mustRows: MustRow[] = jd.must_haves.map((raw) => {
    const m = String(raw);
    const terms = data.termsIn(m);
    const have = terms.filter((t) => data.hasConcept(factText, t) || skills.includes(t));
    const missing = terms.filter((t) => !have.includes(t));
    // "n8n, Make oder Zapier" / "A or B" / "A/B": any one alternative covers it
    const anyOf = /\b(oder|or|bzw\.?)\b|\//i.test(m);
    let status: MustRow["status"];
    if (PREFERENCE.test(m) && (missing.length || !terms.length)) status = "preference";
    else if (!terms.length) status = "needs judgement";
    else if (!missing.length || (anyOf && have.length)) status = "have";
    else if (have.length) status = "partially";
    else status = "missing";
    return { must: m, status, have, missing, evidence: storiesFor(data, have) };
  });

  // Proposed verdict
  const bad = rows.filter((r) => r.status === "not compatible");
  const soft = rows.filter((r) => ["partially", "unknown", "check"].includes(r.status));
  const missing = mustRows.filter((r) => r.status === "missing");
  let verdict: Fit["verdict"] = "apply";
  let reason = "All hard filters pass and every checkable must-have is covered.";
  if (bad.length) {
    verdict = "skip";
    reason = bad.map((r) => `${r.area}: ${r.detail}`).join(" ");
  } else if (missing.length) {
    verdict = "fix first";
    reason = `Missing must-have(s): ${missing.map((r) => r.missing.join(", ")).join("; ")}.`;
  } else if (soft.length) reason = `Passes; check: ${soft.map((r) => r.area).join(", ")}.`;

  return { jd, rows, mustRows, verdict, reason, start, loc };
}

function storiesFor(data: CvData, terms: string[]): string[] {
  const hits = new Set<string>();
  for (const it of data.library().items.values()) {
    if (!it.approved || !it.story) continue;
    if (terms.some((t) => data.hasConcept(`${it.en ?? ""} ${it.de ?? ""}`, t))) hits.add(it.story);
  }
  return [...hits];
}

export function renderFit(app: string, r: Fit): string {
  const t = (rows: FitRow[]): string => rows.map((x) => `| ${x.area} | ${x.status} | ${x.detail} |`).join("\n");
  const m = r.mustRows
    .map((x) => `| ${x.must} | ${x.status} | ${x.have.join(", ") || "—"} | ${x.missing.join(", ") || "—"} | ${x.evidence.map((s) => `stories/${s}.yml`).join(", ") || "—"} |`)
    .join("\n");
  return `# Fit — ${r.jd.company}: ${r.jd.role}

_Generated by \`node src/cv/main.ts fit ${app}\`. The agent completes "Needs judgement" and the final verdict below; the user decides._

## Hard filters

| Check | Status | Detail |
|---|---|---|
${t(r.rows)}

## Must-haves

| Must-have | Status | Have | Missing | Evidence |
|---|---|---|---|---|
${m}

## Proposed verdict (script)

**${r.verdict}**: ${r.reason}

## Needs judgement (agent)

${r.mustRows.filter((x) => x.status === "needs judgement" || x.status === "partially").map((x) => `- ${x.must}: `).join("\n") || "- none"}

## Final verdict (agent, then the user)

- Verdict:
- Reason (one line):
- What to fix first (if "fix first"):
`;
}

/** Keeps the agent's judgement sections when fit.md is written again. */
function mergeAgentSections(file: string, fresh: string): string {
  if (!existsSync(file)) return fresh;
  const old = readFileSync(file, "utf8");
  const cut = "## Needs judgement (agent)";
  if (!/- Verdict:\s*\S/.test(old) || !old.includes(cut)) return fresh;
  return fresh.slice(0, fresh.indexOf(cut)) + old.slice(old.indexOf(cut));
}

/** The fit command: writes fit.md and returns what it prints. */
export function fitCommand(data: CvData, appDir: string, app: string): string {
  const r = assessFit(data, appDir);
  const file = join(appDir, "fit.md");
  writeFileSync(file, mergeAgentSections(file, renderFit(app, r)));
  return [
    ...r.rows.map((x) => `${x.status.padEnd(20)} ${x.area}: ${x.detail}`),
    ...r.mustRows.map((x) => `${x.status.padEnd(20)} must-have: ${x.must}`),
    "",
    `Proposed verdict: ${r.verdict.toUpperCase()} — ${r.reason}`,
    `wrote ${join(app, "fit.md")}`,
  ].join("\n");
}
