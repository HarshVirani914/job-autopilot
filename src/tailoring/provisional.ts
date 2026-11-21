// Provisional library items (spec user stories 22 and 23): a new sentence an agent
// proposes for one application, traced to a story card or the profile, written to
// Resumes/library/provisional.yml with that application as its for_app. The pipeline
// classes each one: new numbers, new skills or tools, company claims, letter openings
// and German text are critical and never go out unattended.

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { isMap, isSeq, parse, parseDocument } from "yaml";

/** The item kinds Resumes' library knows (cv/lib/library.mjs ITEM_KINDS). */
export const ITEM_KINDS = [
  "bullet",
  "headline",
  "summary",
  "letter-stories",
  "letter-custom",
  "letter-company",
  "letter-adaptability",
  "letter-logistics",
  "letter-permit",
  "letter-learn_once",
  "letter-closings",
] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export class ProvisionalError extends Error {}

export interface ProposedItem {
  id: string;
  kind: ItemKind;
  story?: string | undefined;
  angles?: string[] | undefined;
  en?: string | undefined;
  de?: string | undefined;
  sources: string[];
  /** Letter company lines: opening or after_story. */
  place?: "opening" | "after_story" | undefined;
  /** Letter company lines placed after a story: that story's id. */
  after?: string | undefined;
  /** Letter company lines: website or jd. */
  basis?: "website" | "jd" | undefined;
}

export interface Classification {
  critical: boolean;
  reasons: string[];
}

interface LibraryText {
  ids: Set<string>;
  /** Text of every approved item, EN and DE, lower-cased. */
  approved: string;
  numbers: Set<string>;
  /** The story cards a bullet can belong to: the names of library/bullets/*.yml. */
  stories: Set<string>;
}

/**
 * A story card's bare name, as Resumes' provisional.mjs needs it for bullets/{story}.yml:
 * "medical-imaging". An agent may write the source's path instead
 * ("stories/medical-imaging.yml#what_i_did"); that becomes the same name.
 */
export function storyName(story: string): string {
  return story.trim().replace(/#.*$/, "").replace(/^.*\//, "").replace(/\.ya?ml$/i, "");
}

/**
 * Classes an item: critical when it says a number or names a skill no approved
 * library item has, makes a claim about the company, opens a letter, carries German
 * text, or the agent asked for it to be held.
 */
export function classify(
  item: ProposedItem,
  ctx: { library: LibraryText; skills: string[]; company: string; agentCritical: boolean },
): Classification {
  const reasons: string[] = [];
  const text = [item.en, item.de].filter((t) => t).join("\n");
  const newNumbers = [...new Set(numbersIn(text))].filter((n) => !ctx.library.numbers.has(n));
  if (newNumbers.length > 0) reasons.push(`new number: ${newNumbers.join(", ")}`);
  const newSkills = ctx.skills.filter((s) => mentions(text, s) && !mentions(ctx.library.approved, s));
  if (newSkills.length > 0) reasons.push(`new skill or tool: ${dropContained(newSkills).join(", ")}`);
  if (item.kind === "letter-company" || item.kind === "letter-custom") reasons.push("company claim: a company line of the letter");
  else if (companyNames(ctx.company).some((n) => mentions(text, n))) reasons.push(`company claim: names ${ctx.company}`);
  if (item.kind === "letter-company" && item.place === "opening") reasons.push("letter opening");
  if (item.de && item.de.trim() !== "") reasons.push("German text");
  if (ctx.agentCritical) reasons.push("held by the agent");
  return { critical: reasons.length > 0, reasons };
}

/** The approved library's ids, text and numbers, plus the ids already proposed. */
export function loadLibrary(libraryDir: string): LibraryText {
  const ids = new Set<string>();
  const texts: string[] = [];
  const take = (list: unknown): void => {
    if (!Array.isArray(list)) return;
    for (const it of list as Record<string, unknown>[]) {
      if (typeof it?.["id"] === "string") ids.add(it["id"]);
      if (it?.["approved"] === true) texts.push(String(it["en"] ?? ""), String(it["de"] ?? ""));
    }
  };
  const bullets = join(libraryDir, "bullets");
  const stories = new Set<string>();
  if (existsSync(bullets)) {
    for (const f of readdirSync(bullets).filter((n) => n.endsWith(".yml")).sort()) {
      stories.add(f.slice(0, -".yml".length));
      take(load(join(bullets, f))["bullets"]);
    }
  }
  const summaries = load(join(libraryDir, "summaries.yml"));
  take(summaries["headlines"]);
  take(summaries["summaries"]);
  for (const list of Object.values(load(join(libraryDir, "cover-letter-blocks.yml")))) take(list);
  take(load(join(libraryDir, "provisional.yml"))["items"]);
  const approved = texts.join("\n").toLowerCase();
  return { ids, approved, numbers: new Set(numbersIn(approved)), stories };
}

/** Checks the item's shape the way Resumes' loadProvisional and check-truth will. */
export function validate(item: ProposedItem, library: LibraryText): void {
  if (library.ids.has(item.id)) throw new ProvisionalError(`Library id ${item.id} is taken; choose another id.`);
  if (item.kind === "bullet" && !item.story) throw new ProvisionalError("A bullet needs story: the story card it belongs to.");
  if (item.kind === "bullet" && item.story && !library.stories.has(storyName(item.story))) {
    throw new ProvisionalError(
      `There is no story card ${storyName(item.story)} (library/bullets/${storyName(item.story)}.yml); story is one of: ${[...library.stories].join(", ")}.`,
    );
  }
  if (!item.en?.trim() && !item.de?.trim()) throw new ProvisionalError("An item needs en or de text.");
  if (item.kind === "letter-company") {
    if (!item.place) throw new ProvisionalError("A letter-company item needs place: opening or after_story.");
    if (item.place === "after_story" && !item.after) throw new ProvisionalError("A company line after a story needs after: the story id.");
  }
}

/**
 * Appends the item to provisional.yml for one application, keeping the file's
 * comments. The caller serialises writers (the store's transaction lock).
 */
export function appendItem(file: string, item: ProposedItem, extra: { forApp: string; critical: boolean; proposed: string }): void {
  const doc = parseDocument(existsSync(file) ? readFileSync(file, "utf8") : "items: []\n");
  const entry: Record<string, unknown> = { id: item.id, kind: item.kind };
  if (item.story) entry["story"] = item.kind === "bullet" ? storyName(item.story) : item.story;
  entry["for_app"] = extra.forApp;
  if (item.angles && item.angles.length > 0) entry["angles"] = item.angles;
  if (item.place) entry["place"] = item.place;
  if (item.after) entry["after"] = item.after;
  if (item.basis) entry["basis"] = item.basis;
  if (item.en) entry["en"] = item.en;
  if (item.de) entry["de"] = item.de;
  entry["sources"] = item.sources;
  entry["critical"] = extra.critical;
  entry["proposed"] = extra.proposed;
  const items = doc.get("items", true);
  if (isSeq(items)) {
    items.flow = false;
    items.add(doc.createNode(entry));
  } else if (isMap(doc.contents) || doc.contents === null) {
    doc.set("items", doc.createNode([entry]));
  } else {
    throw new ProvisionalError(`${file} is not a map with items:`);
  }
  // New strings are quoted: Resumes reads the file with js-yaml (YAML 1.1), which would
  // turn a bare proposed date into a Date. Existing entries keep their style.
  writeFileSync(file, doc.toString({ lineWidth: 90, defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN" }), "utf8");
}

function load(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  const doc = parse(readFileSync(file, "utf8")) as unknown;
  return typeof doc === "object" && doc !== null ? (doc as Record<string, unknown>) : {};
}

/** Numbers as the truth check reads them: digits with "." or "," separators, "," read as ".". */
function numbersIn(text: string): string[] {
  return (text.match(/\d+(?:[.,]\d+)*/g) ?? []).map((n) => n.replace(/,/g, "."));
}

function mentions(text: string, term: string): boolean {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

/** "aws (s3, lambda)" and "aws" both match "AWS"; report the short one only. */
function dropContained(skills: string[]): string[] {
  return skills.filter((s) => !skills.some((o) => o !== s && s.includes(o)));
}

const LEGAL = /\b(gmbh|mbh|ag|se|kg|kgaa|inc|ltd|llc|plc|corp|co|& co\.?|e\.?\s?v)\b\.?/gi;

/** The company's name without its legal form, and its first word when that is distinctive. */
function companyNames(company: string): string[] {
  const clean = company.replace(LEGAL, " ").replace(/\s+/g, " ").trim();
  const first = clean.split(" ")[0] ?? "";
  return [...new Set([clean, ...(first.length >= 3 ? [first] : [])])].filter((n) => n.length >= 2);
}
