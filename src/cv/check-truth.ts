// The truth check: fails when a CV or letter says anything the fact base does not back:
//   - a bullet, headline, summary or letter block that is not an approved library item
//     (edited text may only swap synonyms from config/synonyms.yml and drop words)
//   - a number not found in stories/ or the profile
//   - a skill not in profile.skills
//   - a phrase from the story's facts_i_must_not_claim, an analogy that bridges a missing
//     skill, gap framing, or a phrase the user's config/selection.yml `truth.banned` lists
//   - "N months" with a number `truth.months` does not allow
//   - a provisional item used outside the application it was proposed for, or without sources
//   - a slot value ({start_date}, {city}, {tool}) that is not what job_posting.md gives
//
// Ported from the owner's Resumes repository (cv/check-truth.mjs, MIT; see README). The
// rules about the owner's own facts moved to their config.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import type { CvData } from "./data.ts";
import { formatDate, parseDate, readJobPosting } from "./jd.ts";
import type { JobPosting, Lang, StoryCard, TextRef } from "./types.ts";
import { loadYaml } from "./yaml.ts";

/** Phrases that must never appear, in either language: analogies that bridge a missing skill. */
const ANALOGIES: [RegExp, string][] = [
  [/\b(similar to|same (logic|approach|structure|idea) as|comparable to|transferable (concepts|skills))\b/i, "analogy that bridges a missing skill"],
  [/(ähnlich wie|vergleichbar mit|übertragbar\w*)/i, "analogy that bridges a missing skill"],
];

/** Gap framing: the letter leads with strengths and never apologises for a requirement. */
export const GAP_FRAMING = [
  /\b(although|even though|while) I (do not|don't|have not|haven't|lack)\b/i,
  /\b(my )?lack of\b|\blacking\b|\bmy (weakness|gap)\b|\bnot (yet )?(an )?expert\b/i,
  /\b(obwohl|auch wenn|wenngleich) ich (noch )?(kein\w*|nicht)\b/i,
  /\b(mangelnde|fehlende|geringe) (erfahrung|kenntnisse|praxis)\b|\bnoch kein(e)? (experte|expertin)\b/i,
];
export const gapFraming = (text: string): string[] => GAP_FRAMING.map((re) => text.match(re)?.[0]).filter((m): m is string => Boolean(m));

const NUMBER_WORDS: Record<string, string> = {
  one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10", eleven: "11", twelve: "12",
  ein: "1", eins: "1", zwei: "2", drei: "3", vier: "4", "fünf": "5", sechs: "6", sieben: "7", acht: "8", neun: "9", zehn: "10", elf: "11", "zwölf": "12",
};

const normNum = (n: string): string => {
  let s = n.replace(/\s/g, "");
  if (/^\d{1,3}([.,]\d{3})+$/.test(s)) s = s.replace(/[.,]/g, ""); // thousands separators
  return s.replace(",", ".").replace(/\.0+$/, "");
};
const numbersIn = (t: string): string[] => (t.match(/\d+(?:[.,]\d+)*/g) ?? []).map(normNum);

function mustNotPhrases(story: StoryCard | undefined): string[] {
  const raw = [...(story?.facts_i_must_not_claim ?? []), ...(story?.parts ?? []).flatMap((p) => p.facts_i_must_not_claim ?? [])];
  return raw
    .flatMap((r) => String(r).replace(/\s*\(.*$/, "").split(" / "))
    .map((p) => p.replace(/["“”]/g, "").trim().toLowerCase())
    .filter((p) => p.length >= 4 && p.split(/\s+/).length <= 5);
}

/** Edited text is allowed if, after synonym canonicalisation, its words are an in-order subset of the original. */
export function isAllowedEdit(data: CvData, original: string, edited: string): { ok: true } | { ok: false; word: string } {
  const words = (t: string): string[] => data.canonicalize(t).split(/[^\p{L}\p{N}%.$-]+/u).map((w) => w.replace(/[.,;:]+$/, "")).filter(Boolean);
  const a = words(original);
  let i = 0;
  for (const w of words(edited)) {
    while (i < a.length && a[i] !== w) i++;
    if (i === a.length) return { ok: false, word: w };
    i++;
  }
  return { ok: true };
}

/** Profile text without `application_details`: form-only numbers (address, salary, birth date) never back a CV or letter. */
export function withoutApplicationDetails(profileText: string): string {
  const lines = profileText.split("\n");
  const start = lines.findIndex((l) => /^application_details:/.test(l));
  if (start === -1) return profileText;
  let end = lines.findIndex((l, i) => i > start && /^[A-Za-z_][\w-]*:/.test(l));
  if (end === -1) end = lines.length;
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n");
}

export interface TruthResult {
  errors: string[];
  notes: string[];
  provisional: { id: string; critical: boolean }[];
}

interface Checked {
  where: string;
  text: string;
  stories: string[];
  company?: boolean;
  slotNumbers?: Set<string>;
  learnOnce?: boolean;
}

type Ref = TextRef | { lib?: undefined; text?: string } | null | undefined;

export function checkApp(data: CvData, appDir: string): TruthResult {
  const errors: string[] = [];
  const notes: string[] = [];
  const { items, stories } = data.library();
  const sel = data.config("selection");
  const inventory = new Set(data.skillInventory().map((s) => s.toLowerCase()));
  const storyText = existsSync(data.storiesDir) ? readdirSync(data.storiesDir).map((f) => readFileSync(join(data.storiesDir, f), "utf8")).join("\n") : "";
  const allowedNumbers = new Set([...numbersIn(storyText), ...numbersIn(withoutApplicationDetails(readFileSync(data.profilePath, "utf8")))]);
  // Company facts may carry numbers from the company's own pages or the JD.
  const appFacts = ["company.md", "job_posting.md"].map((f) => join(appDir, f)).filter((f) => existsSync(f));
  const companyNumbers = new Set(numbersIn(appFacts.map((f) => readFileSync(f, "utf8")).join("\n")));
  const banned: [RegExp, string][] = [...ANALOGIES, ...(sel.truth?.banned ?? []).map((b) => [new RegExp(b.pattern, "i"), b.why] as [RegExp, string])];
  const months = sel.truth?.months?.map((m) => String(m).toLowerCase());
  const app = basename(appDir);
  // Slots are filled by select from job_posting.md; their values are checked against it.
  let jd: JobPosting | null = null;
  try {
    jd = readJobPosting(appDir);
  } catch {
    // a letter with slots then fails below
  }
  const expectedSlot = (key: string, value: unknown, lang: Lang): unknown => {
    if (!jd) return null;
    if (key === "start_date") return jd.start_text ?? (jd.start_date ? formatDate(parseDate(jd.start_date), lang) : null);
    if (key === "city") return jd.city ?? null;
    // {tool} names a must-have the CV does not show: it must be one the JD lists.
    if (key === "tool") return (jd.must_haves ?? []).some((m) => String(m).toLowerCase().includes(String(value).toLowerCase())) ? value : null;
    return null;
  };
  const texts: Checked[] = [];
  const provisional: TruthResult["provisional"] = [];

  function checkRef(ref: Ref, lang: Lang, where: string, kinds: string[], story?: string): void {
    if (typeof ref === "string" || ref?.lib == null) {
      errors.push(`${where}: free text — every item must be { lib: id } from the approved library`);
      const t = typeof ref === "string" ? ref : ref?.text;
      if (t) texts.push({ where, text: t, stories: [] });
      return;
    }
    const ids = Array.isArray(ref.lib) ? ref.lib : [ref.lib];
    for (const id of ids) {
      const it = items.get(id);
      if (!it) {
        errors.push(`${where}: unknown library id "${id}"`);
        continue;
      }
      if (it.provisional) {
        // Usable only in the one application it was proposed for, and only with sources.
        if (it.for_app !== app) errors.push(`${where}: provisional "${id}" was proposed for ${it.for_app}, not ${app}`);
        else if (!(it.sources ?? []).length) errors.push(`${where}: provisional "${id}" has no sources (story card or profile field)`);
        else {
          provisional.push({ id, critical: Boolean(it.critical) });
          notes.push(`${where}: provisional "${id}"${it.critical ? " (critical: needs the user before sending)" : ""}`);
        }
      } else if (!it.approved) errors.push(`${where}: "${id}" is not approved`);
      if (!kinds.includes(it.kind)) errors.push(`${where}: "${id}" is a ${it.kind}, expected ${kinds.join(" or ")}`);
      if (story && it.story && it.story !== story) errors.push(`${where}: "${id}" belongs to story "${it.story}", not "${story}"`);
    }
    let text: string;
    try {
      text = data.textOf(ref, lang, where);
    } catch (e) {
      errors.push((e as Error).message);
      return;
    }
    const slotNumbers = new Set<string>();
    for (const [key, value] of Object.entries(ref.slots ?? {})) {
      const expected = expectedSlot(key, value, lang);
      if (expected == null || String(expected) !== String(value)) {
        errors.push(`${where}: slot ${key} is "${String(value)}", but job_posting.md gives ${expected == null ? "none" : `"${String(expected)}"`}`);
      } else for (const n of numbersIn(String(value))) slotNumbers.add(n);
    }
    if (ref.text != null) {
      const orig = data.textOf({ lib: ref.lib, ...(ref.slots ? { slots: ref.slots } : {}) }, lang, where);
      const r = isAllowedEdit(data, orig, text);
      if (!r.ok) errors.push(`${where}: edited text adds "${r.word}" — only synonym swaps (config/synonyms.yml) and removals are allowed; propose a library addition instead`);
      else notes.push(`${where}: edited (allowed): "${text}"`);
    }
    const kindsUsed = ids.map((i) => items.get(i)?.kind);
    texts.push({
      where,
      text,
      stories: ids.map((i) => items.get(i)?.story).filter((s): s is string => Boolean(s)),
      company: kindsUsed.includes("letter-company"),
      slotNumbers,
      learnOnce: kindsUsed.includes("letter-learn_once"),
    });
  }

  // ---- CV ----
  type CvFile = {
    meta?: { lang?: Lang; schema?: number; angle?: string };
    headline?: Ref; summary?: Ref;
    experience?: { ref: string; bullets?: Ref[] }[];
    projects?: { story?: string; name?: string; bullets?: Ref[] }[];
    thesis?: { bullets?: Ref[]; title?: string; meta?: string };
    sidebar?: { skills?: { items: string[] }[] };
    research?: unknown[];
  };
  const cvFile = join(appDir, "cv.content.yml");
  if (existsSync(cvFile)) {
    const cv = (loadYaml(cvFile) ?? {}) as CvFile;
    const lang = cv.meta?.lang ?? "en";
    if (cv.meta?.schema !== 2) errors.push("cv.content.yml: meta.schema must be 2 (library-based content)");
    checkRef(cv.headline, lang, "headline", ["headline"]);
    checkRef(cv.summary, lang, "summary", ["summary"]);
    const angle = cv.meta?.angle ? sel.angles[cv.meta.angle] : undefined;
    for (const e of cv.experience ?? []) {
      const story = data.experienceStory(e.ref, angle?.experience.find((x) => x.ref === e.ref)?.story);
      (e.bullets ?? []).forEach((b, i) => checkRef(b, lang, `experience ${e.ref} #${i + 1}`, ["bullet"], story));
    }
    for (const p of cv.projects ?? []) {
      if (!p.story) errors.push(`project "${p.name ?? ""}": needs a story id`);
      (p.bullets ?? []).forEach((b, i) => checkRef(b, lang, `project ${p.story} #${i + 1}`, ["bullet"], p.story));
    }
    (cv.thesis?.bullets ?? []).forEach((b, i) => checkRef(b, lang, `thesis #${i + 1}`, ["bullet"], "thesis"));
    for (const g of cv.sidebar?.skills ?? []) for (const s of g.items) if (!inventory.has(String(s).toLowerCase())) errors.push(`skill "${s}" is not in profile.skills`);
    if ((cv.research ?? []).length && cv.meta?.angle !== "research") errors.push("research section is only for research / thesis roles");
    for (const k of ["title", "meta"] as const) if (cv.thesis?.[k]) errors.push(`thesis.${k}: comes from library/bullets/thesis.yml — remove the override`);
  } else errors.push("cv.content.yml not found");

  // ---- Letter ----
  const lFile = join(appDir, "cover-letter.content.yml");
  if (existsSync(lFile)) {
    const l = (loadYaml(lFile) ?? {}) as { meta?: { lang?: Lang }; body?: { blocks?: Ref[]; format?: string } };
    const lang = l.meta?.lang ?? "en";
    const blocks = l.body?.blocks ?? [];
    let logistics = 0;
    let learn = 0;
    let adapt = 0;
    let openings = 0;
    blocks.forEach((b, i) => {
      checkRef(b, lang, `letter block ${i + 1}`, ["letter-stories", "letter-custom", "letter-company", "letter-adaptability", "letter-logistics", "letter-permit", "letter-learn_once", "letter-closings"]);
      const lib = typeof b === "object" && b ? b.lib : undefined;
      const ids = lib == null ? [] : Array.isArray(lib) ? lib : [lib];
      const of = (kind: string) => ids.map((id) => items.get(id)).filter((it) => it?.kind === kind);
      logistics += of("letter-logistics").length;
      learn += of("letter-learn_once").length;
      adapt += of("letter-adaptability").length;
      for (const c of [...of("letter-company"), ...of("letter-custom")]) {
        if (!c) continue;
        if (c.for_app !== app) errors.push(`letter block ${i + 1}: "${c.id}" was written for ${c.for_app}, not ${app}`);
        if (c.kind === "letter-company" && !(c.sources ?? []).length) errors.push(`letter block ${i + 1}: "${c.id}" has no sources (company page URL or the JD)`);
        if (c.place === "opening") openings++;
      }
    });
    if (logistics !== 1) errors.push(`letter: needs exactly one logistics paragraph (found ${logistics})`);
    if (learn > 1) errors.push('letter: the "learn-once" sentence may appear at most once');
    if (adapt > 1) errors.push("letter: at most one adaptability sentence");
    if (openings > 1) errors.push("letter: at most one company opening");
    if ((l.body?.format ?? "flat") !== "flat") errors.push("letter: body.format must be flat");
    const body = blocks
      .map((b) => {
        try {
          return data.textOf(b as TextRef, lang);
        } catch {
          return "";
        }
      })
      .join(" ");
    const n = body.split(/\s+/).filter(Boolean).length;
    const W = sel.letter.words;
    if (n < W.min || n > W.max) errors.push(`letter: ${n} words, must be ${W.min}-${W.max}`);
    else notes.push(`letter: ${n} words`);
  }

  // ---- checks over all text ----
  for (const t of texts) {
    for (const n of numbersIn(t.text)) {
      if (!allowedNumbers.has(n) && !t.slotNumbers?.has(n) && !(t.company && companyNumbers.has(n))) {
        errors.push(`${t.where}: number "${n}" not found in stories/ or the profile${t.company ? " (or company.md / the JD)" : ""}`);
      }
    }
    if (!t.learnOnce) for (const g of gapFraming(t.text)) errors.push(`${t.where}: gap framing "${g}" — lead with strengths; use an adaptability block instead`);
    for (const s of t.stories) {
      for (const ph of mustNotPhrases(stories.get(s))) if (t.text.toLowerCase().includes(ph)) errors.push(`${t.where}: must-not-claim phrase "${ph}" (stories/${s}.yml)`);
    }
    for (const [re, why] of banned) {
      const m = t.text.match(re);
      if (m) errors.push(`${t.where}: ${why} — "${m[0]}"`);
    }
    if (months) {
      const dur = t.text.match(/\b(\w+) (months|monate[n]?)\b/i);
      if (dur) {
        const n = (dur[1] as string).toLowerCase();
        if (!months.includes(n) && !months.includes(NUMBER_WORDS[n] ?? "")) errors.push(`${t.where}: "${dur[0]}" — config truth.months allows ${months.join(", ")}`);
      }
    }
  }
  return { errors, notes, provisional: [...new Map(provisional.map((p) => [p.id, p])).values()] };
}

/** The check-truth command: what it prints, and whether it passed. */
export function checkTruthCommand(data: CvData, appDir: string, json: boolean): { ok: boolean; out: string } {
  const { errors, notes, provisional } = checkApp(data, appDir);
  const ok = errors.length === 0;
  if (json) return { ok, out: JSON.stringify({ ok, errors, notes, provisional }, null, 2) };
  const lines = notes.map((n) => `· ${n}`);
  if (!ok) return { ok, out: [...lines, ...errors.map((e) => `✗ ${e}`), "", `truth check FAILED (${errors.length})`].join("\n") };
  return { ok, out: [...lines, "✓ truth check passed"].join("\n") };
}
