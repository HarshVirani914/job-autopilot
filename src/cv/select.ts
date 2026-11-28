// Rule-based selection: reads job_posting.md, config/selection.yml and the approved
// library, writes cv.content.yml, cover-letter.content.yml (when the posting asks for a
// letter) and decisions.md. The same inputs give the same output, and nothing is
// written unless every file can be built.
//
// Ported from the owner's Resumes repository (cv/select.mjs, MIT; see README). The
// experience-to-story mapping and the availability wording now come from the user's
// files instead of the code.

import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { hasTerm, type CvData } from "./data.ts";
import { assessFit } from "./fit.ts";
import { formatDate, formatMonth, availableUntil, locationCase, parseDate, readJobPosting } from "./jd.ts";
import type { JobPosting, Lang, LibraryItem } from "./types.ts";
import { dumpYaml } from "./yaml.ts";

const uniq = <T>(a: T[]): T[] => [...new Set(a)];

interface JdTerms {
  must: string[];
  resp: string[];
  nice: string[];
}
const NO_JD: JdTerms = { must: [], resp: [], nice: [] };

interface Scored {
  id: string;
  score: number;
  angleHit: number;
  must: string[];
  resp: string[];
  nice: string[];
  pref: number;
}

/** Picks the angle from JD keywords, or the role type's override. */
export function pickAngle(data: CvData, jd: JobPosting): { angle: string; scores: Record<string, { score: number; hits: string[] }>; forced: boolean } {
  const sel = data.config("selection");
  const forced = sel.angle.force_by_role_type?.[jd.role_type];
  const fields: Record<string, string> = {
    title: jd.role ?? "",
    must_haves: (jd.must_haves ?? []).join("\n"),
    responsibilities: (jd.responsibilities ?? []).join("\n"),
    nice_to_haves: (jd.nice_to_haves ?? []).join("\n"),
  };
  const scores: Record<string, { score: number; hits: string[] }> = {};
  for (const angle of sel.angle.order) {
    let s = 0;
    const hits: string[] = [];
    for (const kw of sel.angle.keywords[angle] ?? []) {
      for (const [field, w] of Object.entries(sel.angle.weights)) {
        if (data.hasConcept(fields[field] ?? "", kw)) {
          s += w;
          hits.push(`${kw} (${field})`);
        }
      }
    }
    scores[angle] = { score: s, hits };
  }
  const score = (a: string): number => scores[a]?.score ?? 0;
  const best = forced ?? sel.angle.order.reduce((a, b) => (score(b) > score(a) ? b : a));
  return { angle: best, scores, forced: Boolean(forced) };
}

/** Specific JD terms; generic ones ("AI") are dropped, as they match almost every item. */
function jdTermsOf(data: CvData, jd: JobPosting): JdTerms {
  const generic = new Set(data.config("selection").generic_terms.map((t) => t.toLowerCase()));
  const keep = (t: string): boolean => !data.expand(t).some((x) => generic.has(x));
  const of = (list: string[] | undefined): string[] => uniq((list ?? []).flatMap((x) => data.termsIn(String(x)))).filter(keep);
  return { must: of(jd.must_haves), resp: of(jd.responsibilities), nice: of(jd.nice_to_haves) };
}

/** +10 angle, +4 per must-have, +2 per responsibility, +1 per nice-to-have, + preference. */
function scoreItem(data: CvData, item: LibraryItem, angle: string, jdTerms: JdTerms, prefer: string[]): Scored {
  const t = `${item.en ?? ""} ${item.de ?? ""}`;
  const hit = (list: string[]): string[] => list.filter((x) => data.hasConcept(t, x));
  const must = hit(jdTerms.must);
  const resp = hit(jdTerms.resp);
  const nice = hit(jdTerms.nice);
  const idx = prefer.indexOf(item.id);
  const pref = idx === -1 ? 0 : prefer.length - idx;
  const angleHit = item.angles.includes(angle) ? 10 : 0;
  return { id: item.id, score: angleHit + 4 * must.length + 2 * resp.length + nice.length + pref, angleHit, must, resp, nice, pref };
}
const jdRelevant = (s: Scored): boolean => s.must.length + s.resp.length + s.nice.length > 0;

/** Ties keep the library's own order (the order items were written and approved in). */
function ranked(data: CvData, items: LibraryItem[], angle: string, jdTerms: JdTerms, prefer: string[], keep: (s: Scored) => boolean): Scored[] {
  const order = [...data.library().items.keys()];
  return items
    .map((it) => scoreItem(data, it, angle, jdTerms, prefer))
    .filter(keep)
    .sort((a, b) => b.score - a.score || order.indexOf(a.id) - order.indexOf(b.id));
}

const why = (s: Scored): string =>
  [
    s.angleHit ? "angle" : null,
    s.must.length ? `must-haves: ${s.must.join(", ")}` : null,
    s.resp.length ? `responsibilities: ${s.resp.join(", ")}` : null,
    s.nice.length ? `nice-to-haves: ${s.nice.join(", ")}` : null,
    s.pref ? `preference +${s.pref}` : null,
  ].filter(Boolean).join("; ");

const jdText = (jd: JobPosting): string => [jd.role, ...(jd.must_haves ?? []), ...(jd.responsibilities ?? []), ...(jd.nice_to_haves ?? [])].join("\n");

type LibRef = { lib: string | string[]; slots?: Record<string, unknown> };

export interface CvContent {
  meta: { schema: 2; company: string; role: string; lang: Lang; angle: string; template: string; layout?: string | undefined };
  headline: LibRef;
  summary: LibRef;
  sidebar: { skills: { group: string; items: string[] }[]; certifications?: string[] | undefined; availability: string; current_focus: string[]; show: string[] };
  awards?: string[] | undefined;
  experience: { ref: string; bullets: LibRef[] }[];
  projects: { story: string; bullets: LibRef[] }[];
  thesis?: { bullets: LibRef[] };
  research: { text: string }[];
}

export function select(data: CvData, opts: { jd: JobPosting | null; angle: string; lang: Lang }): { content: CvContent; log: string[]; jdTerms: JdTerms; shownStories: Set<string> } {
  const { jd, angle, lang } = opts;
  const base = jd === null;
  const sel = data.config("selection");
  const A = sel.angles[angle];
  if (!A) throw new Error(`no config for angle "${angle}"`);
  const { items } = data.library();
  const profile = data.profile();
  const bullets = [...items.values()].filter((i) => i.approved && i.kind === "bullet");
  const jdTerms = jd ? jdTermsOf(data, jd) : NO_JD;
  const log: string[] = [];

  // Experience. An entry with `include_if_jd` appears only when the JD mentions one of
  // those terms. Within an entry: at most one bullet per sub-project (`part`).
  const experience: CvContent["experience"] = [];
  const storyOf = new Map<string, string>();
  for (const e of A.experience) {
    if (e.include_if_jd) {
      const hit = jd ? e.include_if_jd.filter((t) => data.hasConcept(jdText(jd), t)) : [];
      if (!hit.length) {
        log.push(`- Experience \`${e.ref}\`: left out (JD mentions none of: ${e.include_if_jd.join(", ")})`);
        continue;
      }
      log.push(`- Experience \`${e.ref}\`: included because the JD mentions ${hit.join(", ")}`);
    }
    const story = data.experienceStory(e.ref, e.story);
    storyOf.set(e.ref, story);
    const own = bullets.filter((b) => b.story === story);
    if (!own.length) {
      throw new Error(`experience "${e.ref}": no approved bullets in library/bullets/${story}.yml (set story: on the entry in config/selection.yml or profile.experience)`);
    }
    const seenParts = new Set<string>();
    const picked = ranked(data, own, angle, jdTerms, e.prefer ?? [], () => true)
      .filter((p) => {
        const part = items.get(p.id)?.part;
        if (!part) return true;
        if (seenParts.has(part)) return false;
        seenParts.add(part);
        return true;
      })
      .slice(0, e.max);
    experience.push({ ref: e.ref, bullets: picked.map((p) => ({ lib: p.id })) });
    log.push(`- Experience \`${e.ref}\` bullets: ${picked.map((p) => `\`${p.id}\` (${p.score}: ${why(p)})`).join(", ")}`);
  }
  const startOf = (ref: string): string => {
    const x = profile.experience?.find((p) => p.id === ref);
    if (!x) throw new Error(`experience "${ref}" is not in profile.experience`);
    return String(x.start_date);
  };
  experience.sort((a, b) => startOf(b.ref).localeCompare(startOf(a.ref)));

  // Projects. A bullet qualifies when it carries the angle or mentions a JD term. Stories
  // rank by the sum of their best `per_project` bullets plus the angle's preference; a
  // story needs the preference or a JD hit to be considered.
  const storyRank = sel.project_pool
    .map((story) => {
      const top = ranked(data, bullets.filter((b) => b.story === story), angle, jdTerms, [], (s) => Boolean(s.angleHit) || jdRelevant(s)).slice(0, A.projects.per_project);
      const idx = A.projects.prefer.indexOf(story);
      const pref = idx === -1 ? 0 : (A.projects.prefer.length - idx) * 3;
      return { story, top, score: top.reduce((s, x) => s + x.score, 0) + pref, pref };
    })
    .filter((r) => r.top.length > 0 && (r.pref > 0 || r.top.some(jdRelevant)))
    .sort((a, b) => b.score - a.score || a.story.localeCompare(b.story))
    .slice(0, A.projects.max);
  const projects = storyRank.map((r) => ({ story: r.story, bullets: r.top.map((x) => ({ lib: x.id })) }));
  log.push(`- Projects (max ${A.projects.max}): ${storyRank.map((r) => `\`${r.story}\` (${r.score}${r.pref ? `, preference +${r.pref}` : ""})`).join(", ") || "none"}`);
  for (const r of storyRank) log.push(`  - \`${r.story}\`: ${r.top.map((x) => `\`${x.id}\` (${x.score}: ${why(x)})`).join(", ")}`);

  // Thesis
  let thesis: CvContent["thesis"] | null = null;
  if (A.thesis.include) {
    const picked = ranked(data, bullets.filter((b) => b.story === "thesis"), angle, jdTerms, A.thesis.prefer ?? [], (s) => s.score >= sel.min_score).slice(0, A.thesis.max ?? 3);
    thesis = { bullets: picked.map((p) => ({ lib: p.id })) };
    log.push(`- Thesis section: ${picked.map((p) => `\`${p.id}\``).join(", ")}`);
  } else log.push(`- Thesis section: omitted for angle ${angle}`);

  // Skills: config groups; JD must-have skills the user has go first; a must-have skill
  // missing from the groups but in the profile is put at the front of group 1.
  const inventory = data.skillInventory();
  const jdSkillTerms = [...jdTerms.must, ...jdTerms.resp];
  const isJd = (s: string): boolean => jdSkillTerms.some((t) => data.expand(t).some((x) => hasTerm(s, x) || s.toLowerCase() === x));
  const isJdExact = (s: string): boolean => jdSkillTerms.some((t) => data.expand(t).includes(s.toLowerCase()));
  const groups = A.skills.map((g) => ({ group: lang === "de" && g.group_de ? g.group_de : g.group, items: [...g.items] }));
  const inGroups = new Set(groups.flatMap((g) => g.items.map((s) => s.toLowerCase())));
  const extra = inventory.filter((s) => !inGroups.has(s.toLowerCase()) && isJdExact(s));
  if (extra.length && groups[0]) groups[0].items.unshift(...extra);
  for (const g of groups) g.items.sort((a, b) => Number(isJd(b)) - Number(isJd(a)));
  groups.sort((a, b) => Number(b.items.some(isJd)) - Number(a.items.some(isJd)));
  const jdSkills = groups.flatMap((g) => g.items).filter(isJd);
  log.push(`- Skills: JD terms first (${jdSkills.join(", ") || "none matched"})${extra.length ? `; added from profile: ${extra.join(", ")}` : ""}`);

  const content: CvContent = {
    meta: { schema: 2, company: jd ? jd.company : "Portfolio", role: jd ? jd.role : angle, lang, angle, template: A.accent, layout: sel.layout },
    headline: { lib: A.headline },
    summary: { lib: A.summary },
    sidebar: {
      skills: groups,
      certifications: A.certifications,
      availability: availabilityLine(data, lang, jd),
      current_focus: [],
      show: [...sel.show.filter((s) => !(base && s === "availability")), ...(A.research ? ["research"] : [])],
    },
    awards: A.awards,
    experience,
    projects,
    ...(thesis ? { thesis } : {}),
    research: A.research ? (profile.research ?? []).map((r) => ({ text: r.summary ? `${r.topic}: ${r.summary}` : r.topic })) : [],
  };
  log.unshift(`- Headline \`${A.headline}\`, summary \`${A.summary}\` (fixed per angle in config/selection.yml)`);
  const shownStories = new Set([...experience.map((e) => storyOf.get(e.ref) as string), ...projects.map((p) => p.story), ...(thesis ? ["thesis"] : [])]);
  return { content, log, jdTerms, shownStories };
}

const LEGAL_FORM = /\s+(GmbH\s*&\s*Co\.?\s*KGaA|GmbH\s*&\s*Co\.?\s*KG|gGmbH|GmbH|mbH|AG|SE|KGaA|KG|OHG|e\.\s?V\.|Inc\.?|Ltd\.?|LLC|plc)\s*$/i;

/** "Sehr geehrtes bitaggregat-Team," / "Dear bitaggregat Hiring Team,": the company without its legal form. */
export function teamSalutation(company: string | undefined, de: boolean): string {
  const name = String(company ?? "").replace(LEGAL_FORM, "").trim();
  if (de) return name && !/\s/.test(name) ? `Sehr geehrtes ${name}-Team,` : "Sehr geehrtes Recruiting-Team,";
  return name ? `Dear ${name} Hiring Team,` : "Dear Hiring Team,";
}

/**
 * The letter's greeting. Frau/Herr and Ms/Mr take a surname only; with a first name
 * alone the letter stays formal and greets the company's team, and so it does with no
 * contact person at all.
 */
export function salutation(jd: Pick<JobPosting, "company" | "contact">, de: boolean): string {
  const c = jd.contact ?? {};
  const last = c.last_name || null;
  if (!c.name || !last) return teamSalutation(jd.company, de);
  if (c.gender === "f") return de ? `Sehr geehrte Frau ${last},` : `Dear Ms ${last},`;
  if (c.gender === "m") return de ? `Sehr geehrter Herr ${last},` : `Dear Mr ${last},`;
  return de ? `Guten Tag ${c.name} ${last},` : `Dear ${c.name} ${last},`;
}

export interface LetterContent {
  meta: { schema: 2; company: string; role: string; lang: Lang; signature_block: false };
  recipient: { org: string; team: string; address: string; salutation_line: string };
  date: string | undefined;
  subject: string;
  sidebar_bewerbung: string[];
  body: { format: "flat"; blocks: LibRef[] };
  closing: string;
}

export function selectLetter(
  data: CvData,
  opts: { jd: JobPosting; angle: string; lang: Lang; app: string; shownStories: Set<string>; needsAdaptability: boolean },
): { letter: LetterContent; log: string[] } {
  const { jd, angle, lang, app, shownStories, needsAdaptability } = opts;
  const sel = data.config("selection");
  const A = sel.angles[angle];
  if (!A) throw new Error(`no config for angle "${angle}"`);
  const { items } = data.library();
  const item = (id: string): LibraryItem | undefined => items.get(id);
  const jdTerms = jdTermsOf(data, jd);
  const approvedFor = (kind: string): LibraryItem[] => [...items.values()].filter((i) => i.approved && i.kind === kind && i.for_app === app);
  // Company layer: one opening built from the company's own words or the JD's idea of
  // the role, plus bridges that end a story paragraph.
  const company = approvedFor("letter-company");
  const opening = company.filter((c) => c.place === "opening").slice(0, 1);
  const bridges = company.filter((c) => c.place === "after_story");
  const SP = sel.letter.story_paragraphs;
  const maxStories = opening.length ? SP.max_with_opening ?? SP.max : SP.max;
  // The letter only tells stories the CV also shows.
  const stories = [...items.values()].filter((i) => i.approved && i.kind === "letter-stories" && i.story !== null && shownStories.has(i.story));
  const picked = ranked(data, stories, angle, jdTerms, A.letter.prefer, (s) => s.score >= sel.min_score).slice(0, maxStories);
  const customs = approvedFor("letter-custom");
  // Adaptability: one quiet sentence with evidence when the fit check found a must-have
  // the CV does not show. It never names the missing thing.
  const adaptPrefer = sel.letter.adaptability?.prefer ?? [];
  const adaptSkipped = (sel.letter.adaptability?.skip_for_apps ?? []).includes(app);
  const adapt = needsAdaptability && !adaptSkipped
    ? adaptPrefer.map(item).filter((i): i is LibraryItem => Boolean(i?.approved && i.kind === "letter-adaptability")).slice(0, 1)
    : [];
  // start_text ("April or May 2027") wins over the formatted date when the user gave a range.
  if (!jd.start_date && !jd.start_text) throw new Error("job_posting.md: start_date is missing — ask the user for the start date");
  const start = jd.start_text ?? formatDate(parseDate(jd.start_date), lang);
  const loc = locationCase(data, jd.city, jd.work_mode);
  const fullTime = jd.role_type === "full-time";
  const baseLogisticsId = ({ remote: "logistics-remote", commute: "logistics-commute", relocate: "logistics-relocate" } as Record<string, string>)[loc];
  // Full-time roles use the "-fulltime" variant when the library has an approved one.
  const ftId = baseLogisticsId && `${baseLogisticsId}-fulltime`;
  const logisticsId = fullTime && ftId && item(ftId)?.approved ? ftId : baseLogisticsId;
  // A student permit sentence covers work alongside studies; full-time letters leave it
  // out unless config letter.permit_fulltime names one.
  const permitId = fullTime ? sel.letter.permit_fulltime ?? null : sel.letter.permit ?? null;
  if (!logisticsId) throw new Error(`location case "${loc}": set city and work_mode in job_posting.md (ask the user when the JD does not say)`);
  const de = lang === "de";
  const greeting = salutation(jd, de);
  const roleTypeLabel = ({
    werkstudent: de ? "Werkstudent" : "Working student",
    internship: de ? "Praktikum" : "Internship",
    "full-time": de ? "Vollzeit" : "Full-time",
    "part-time": de ? "Teilzeit" : "Part-time",
    freelance: "Freelance",
  } as Record<string, string>)[jd.role_type] ?? jd.role_type;
  const hours = data.profile().logistics?.weekly_hours;
  const letter: LetterContent = {
    meta: { schema: 2, company: jd.company, role: jd.role, lang, signature_block: false },
    recipient: { org: jd.company, team: "", address: jd.address ?? "", salutation_line: greeting },
    date: jd.send_date,
    subject: `${de ? "Bewerbung als" : "Application:"} ${jd.role}${jd.job_id ? ` (${de ? "Kennziffer" : "Job ID"} ${jd.job_id})` : ""}`,
    sidebar_bewerbung: [
      roleTypeLabel,
      jd.city ?? "",
      `Start: ${start}`,
      fullTime || !hours ? "" : de ? `${hours.semester} Std./Woche (Semester), ${hours.breaks} (vorlesungsfrei)` : `${hours.semester} h/week (semester), ${hours.breaks} (breaks)`,
    ].filter(Boolean),
    body: { format: "flat", blocks: [] },
    closing: de ? "Mit freundlichen Grüßen" : "Kind regards,",
  };
  // A story paragraph carries the bridge written for its story.
  const storyBlock = (p: Scored): LibRef => {
    const b = bridges.find((x) => x.after === item(p.id)?.story);
    return b ? { lib: [p.id, b.id] } : { lib: p.id };
  };
  const assemble = (): LibRef[] => [
    ...opening.map((x) => ({ lib: x.id })),
    ...picked.slice(0, 1).map(storyBlock),
    // approved application-specific lines (library `custom:` with for_app = this folder)
    ...customs.map((x) => ({ lib: x.id })),
    ...picked.slice(1).map(storyBlock),
    ...adapt.map((x) => ({ lib: x.id })),
    { lib: permitId ? [logisticsId, permitId] : logisticsId, slots: { city: jd.city, start_date: start } },
    { lib: sel.letter.closing },
  ];
  // Stay inside the word limit: drop the weakest supporting story first, then adaptability.
  const words = (blocks: LibRef[]): number => blocks.map((b) => data.textOf(b, lang)).join(" ").split(/\s+/).filter(Boolean).length;
  const dropped: string[] = [];
  let blocks = assemble();
  while (words(blocks) > sel.letter.words.max) {
    if (picked.length > 1) dropped.push((picked.pop() as Scored).id);
    else if (adapt.length) dropped.push((adapt.pop() as LibraryItem).id);
    else break;
    blocks = assemble();
  }
  letter.body.blocks = blocks;
  const usedBridges = bridges.filter((b) => picked.some((p) => item(p.id)?.story === b.after));
  const log = [
    `- Company opening: ${opening[0] ? `\`${opening[0].id}\` (basis: ${opening[0].basis ?? "website"})` : "none approved yet (one is proposed from company.md)"}`,
    `- Company bridges: ${usedBridges.map((b) => `\`${b.id}\` after ${b.after}`).join(", ") || "none"}${bridges.length > usedBridges.length ? `; unused (story not in the letter): ${bridges.filter((b) => !usedBridges.includes(b)).map((b) => `\`${b.id}\``).join(", ")}` : ""}`,
    ...(customs.length ? [`- Application-specific lines: ${customs.map((x) => `\`${x.id}\``).join(", ")}`] : []),
    `- Story paragraphs (only stories shown on the CV, max ${maxStories}): ${picked.map((p) => `\`${p.id}\` (${p.score}: ${why(p)})`).join(", ")}`,
    `- Adaptability: ${adapt[0] ? `\`${adapt[0].id}\` (a must-have is not shown on the CV)` : adaptSkipped ? "skipped for this application (config letter.adaptability.skip_for_apps)" : needsAdaptability ? "none approved (see config letter.adaptability)" : "not needed"}`,
    ...(dropped.length ? [`- Dropped to stay under ${sel.letter.words.max} words: ${dropped.map((d) => `\`${d}\``).join(", ")}`] : []),
    `- Logistics: \`${logisticsId}\` (location case ${loc}), start ${start} (the user's answer); permit ${permitId ? `\`${permitId}\`` : "none"}`,
    `- Closing: \`${sel.letter.closing}\`; salutation "${greeting}"${jd.contact?.name ? "" : " (no contact person given)"}`,
  ];
  return { letter, log };
}

/** One availability line from profile.logistics and the user's start date. */
export function availabilityLine(data: CvData, lang: Lang, jd: JobPosting | null): string {
  const L = data.profile().logistics ?? {};
  const de = lang === "de";
  const start = jd?.start_text
    ? `Start: ${jd.start_text}`
    : jd?.start_date
      ? `Start: ${formatDate(parseDate(jd.start_date), lang)}`
      : de ? "Start mit etwa zwei Wochen Vorlauf" : "Start with about two weeks' notice";
  const move = jd && locationCase(data, jd.city, jd.work_mode) === "relocate" ? (de ? `Umzug nach ${jd.city} möglich` : `open to relocating to ${jd.city}`) : null;
  if (jd?.role_type === "full-time" || !L.weekly_hours) {
    return [jd?.role_type === "full-time" ? (de ? "Vollzeit" : "Full-time") : null, start, move].filter(Boolean).join(" · ");
  }
  const hours = de
    ? `${L.weekly_hours.semester} Std./Woche im Semester, ${L.weekly_hours.breaks} in der vorlesungsfreien Zeit`
    : `${L.weekly_hours.semester} h/week in the semester, ${L.weekly_hours.breaks} in breaks`;
  const end = availableUntil(data);
  const until = end ? (de ? `bis ca. ${formatMonth(end, lang)}` : `until about ${formatMonth(end, lang)}`) : null;
  return [start, hours, until, move].filter(Boolean).join(" · ");
}

/** JD terms the user has (fact base) but no selected CV item says: candidates for a library addition. */
function proposalCandidates(data: CvData, content: CvContent, jdTerms: JdTerms): string[] {
  const { items } = data.library();
  const refs = [content.headline, content.summary, ...content.experience.flatMap((e) => e.bullets), ...content.projects.flatMap((p) => p.bullets), ...(content.thesis?.bullets ?? [])];
  const shown = refs
    .flatMap((r) => (Array.isArray(r.lib) ? r.lib : [r.lib]))
    .map((id) => `${items.get(id)?.en ?? ""} ${items.get(id)?.de ?? ""}`)
    .join("\n");
  const facts = data.factBaseText();
  return uniq([...jdTerms.must, ...jdTerms.resp, ...jdTerms.nice]).filter((t) => data.hasConcept(facts, t) && !data.hasConcept(shown, t));
}

/** The select command: writes cv.content.yml, cover-letter.content.yml and decisions.md. */
export function selectCommand(data: CvData, appDir: string): string {
  const jd = readJobPosting(appDir);
  if (!jd.start_date) throw new Error("job_posting.md: start_date is missing — ask the user for the start date");
  if (jd.cover_letter && !jd.send_date) throw new Error("job_posting.md: send_date is missing — ask the user");
  const { angle, scores, forced } = pickAngle(data, jd);
  const lang = jd.cv_lang;
  const { content, log, jdTerms, shownStories } = select(data, { jd, angle, lang });
  const fit = assessFit(data, appDir);
  const gaps = fit.mustRows.filter((r) => r.status !== "have" || r.missing.length);
  // Preferences ("idealerweise", "a plus") are not gaps; only real must-haves call for adaptability.
  const needsAdaptability = gaps.some((g) => ["missing", "partially"].includes(g.status));
  const app = basename(appDir);
  const letterOut = jd.cover_letter ? selectLetter(data, { jd, angle, lang, app, shownStories, needsAdaptability }) : null;
  const candidates = proposalCandidates(data, content, jdTerms);

  const d = [
    `# Decisions — ${jd.company}: ${jd.role}`,
    "",
    "_Generated by `node src/cv/main.ts select`. Rules: config/selection.yml._",
    "",
    "## Angle",
    "",
    `**${angle}**${forced ? ` (forced by role_type ${jd.role_type})` : ""}. Scores: ${Object.entries(scores).map(([a, s]) => `${a} ${s.score}`).join(", ")}.`,
    `Hits for ${angle}: ${scores[angle]?.hits.join(", ") || "—"}`,
    "",
    "## CV",
    "",
    ...log,
  ];
  if (letterOut) d.push("", "## Cover letter", "", ...letterOut.log, "", "### Factual claims and sources (agent fills in after the truth check)", "", "| Claim | Source |", "|---|---|", "|  |  |");
  d.push(
    "", "## Must-haves the CV does not show yet (internal only)", "",
    ...(gaps.length ? gaps.map((g) => `- ${g.must}: ${g.status}${g.missing.length ? `; not in the fact base: ${g.missing.join(", ")}` : ""}`) : ["- none"]),
    "", 'The letter never names these. It leads with strengths; when one of them is `missing` or `partially`, one adaptability sentence (config `letter.adaptability`) gives a quiet sense of fast learning. `preference` rows ("idealerweise", "a plus") are not gaps. A "learn-once" sentence is added only if the user asks.',
    "", "## Proposal candidates", "",
    "JD terms the user has in their stories or profile but that no selected CV item mentions. Each is a candidate for a library addition, sourced from the story card:", "",
    ...(candidates.length ? candidates.map((t) => `- ${t}`) : ["- none"]),
  );

  // Write everything only after all parts succeeded.
  const header = '# Generated by `node src/cv/main.ts select`. Allowed hand edits: synonym swaps (config/synonyms.yml)\n# and removing a clause, via { lib: id, text: "..." }. Anything else = library addition.\n';
  writeFileSync(join(appDir, "cv.content.yml"), header + dumpYaml(content));
  if (letterOut) writeFileSync(join(appDir, "cover-letter.content.yml"), `# Generated by \`node src/cv/main.ts select\`.\n${dumpYaml(letterOut.letter)}`);
  writeFileSync(join(appDir, "decisions.md"), `${d.join("\n")}\n`);
  return `✓ angle ${angle}; wrote cv.content.yml${letterOut ? ", cover-letter.content.yml" : ""}, decisions.md${candidates.length ? `\n  proposal candidates: ${candidates.join(", ")}` : ""}`;
}
