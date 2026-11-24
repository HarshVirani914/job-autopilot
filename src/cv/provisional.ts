// Deciding provisional library items (library/provisional.yml in the user data
// directory): approve moves an item into the main library as approved text, with the
// user's edits; reject drops it. Tailoring adds the items (src/tailoring/provisional.ts).
//
// Ported from the owner's Resumes repository (cv/lib/provisional.mjs, MIT; see README).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";

export const PROVISIONAL_FILE = "provisional.yml";

export const ITEM_KINDS = [
  "bullet", "headline", "summary",
  "letter-stories", "letter-custom", "letter-company", "letter-adaptability",
  "letter-logistics", "letter-permit", "letter-learn_once", "letter-closings",
] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export interface ProvisionalItem {
  id: string;
  kind: ItemKind;
  for_app: string;
  story?: string;
  en?: string;
  de?: string;
  sources?: string[];
  critical?: boolean;
  proposed?: string;
  [key: string]: unknown;
}

export const PROVISIONAL_HEADER = `# Provisional library items — proposed for ONE application each, not yet approved.
# check-truth accepts an item only in the application named by for_app, and only with
# sources. The user approves (promote), edits or rejects them in the morning review or
# with \`node src/cv/main.ts provisional\`.
#
# Item shape:
#   - id: acme-xyz
#     kind: bullet            # bullet | headline | summary | letter-<block kind>
#     story: acme             # bullets: the story card the item belongs to
#     for_app: Acme_AIIntern  # the one application it may be used in
#     angles: [automation]
#     en: "..."
#     de: "..."
#     sources: ["stories/acme.yml#what_i_did"]
#     critical: false         # true = new number, new skill/tool, company claim,
#                             # letter opening or German text: never sent unattended
#     proposed: "2026-11-15"
`;

const YAML_OPTIONS = { version: "1.1", lineWidth: 90 } as const;

/** The provisional items in `libraryDir`, checked for shape; none when the file is missing. */
export function loadProvisional(libraryDir: string): ProvisionalItem[] {
  const file = join(libraryDir, PROVISIONAL_FILE);
  if (!existsSync(file)) return [];
  const doc = parse(readFileSync(file, "utf8")) as { items?: unknown } | null;
  const list = (Array.isArray(doc?.items) ? doc.items : []) as Partial<ProvisionalItem>[];
  for (const it of list) {
    const where = `${PROVISIONAL_FILE}: "${String(it?.id)}"`;
    if (!it?.id) throw new Error(`${PROVISIONAL_FILE}: item without id`);
    if (!(ITEM_KINDS as readonly unknown[]).includes(it.kind)) throw new Error(`${where}: kind must be one of ${ITEM_KINDS.join(", ")}`);
    if (!it.for_app) throw new Error(`${where}: needs for_app ({Company}_{Role})`);
    if (it.kind === "bullet" && !it.story) throw new Error(`${where}: a bullet needs its story id`);
  }
  return list as ProvisionalItem[];
}

/** A story card's bare name: "stories/medical-imaging.yml#what_i_did" is "medical-imaging". */
export const storyName = (story: unknown): string =>
  String(story ?? "").trim().replace(/#.*$/, "").replace(/^.*\//, "").replace(/\.ya?ml$/i, "");

/** Where an approved item of a kind lives: [file relative to library/, top-level key]. */
export function targetOf(item: ProvisionalItem): [string, string] {
  if (item.kind === "bullet") return [join("bullets", `${storyName(item.story)}.yml`), "bullets"];
  if (item.kind === "headline") return ["summaries.yml", "headlines"];
  if (item.kind === "summary") return ["summaries.yml", "summaries"];
  return ["cover-letter-blocks.yml", item.kind.slice("letter-".length)];
}

const KEEP_FOR_APP = new Set<ItemKind>(["letter-custom", "letter-company"]);

/** The item as it is saved in the main library (approved, without provisional fields). */
export function libraryEntry(item: ProvisionalItem): Record<string, unknown> {
  const { kind, critical: _c, proposed: _p, for_app, story, ...rest } = item;
  return {
    ...rest,
    ...(KEEP_FOR_APP.has(kind) ? { for_app } : {}),
    ...(kind !== "bullet" && story != null ? { story } : {}), // a bullet's story is its file
    approved: true,
  };
}

/** Inserts a YAML list item at the end of the top-level `key:` list, keeping comments. */
export function insertIntoSection(src: string, key: string, entry: Record<string, unknown>, date: string): string {
  const block = stringify([entry], YAML_OPTIONS)
    .trimEnd()
    .split("\n")
    .map((l) => `  ${l}`)
    .map((l) => (/^\s+approved: true$/.test(l) ? `${l}   # approved ${date}` : l));
  const trimmed = src.replace(/\s+$/, "");
  const lines = trimmed.split("\n");
  const head = lines.findIndex((l) => new RegExp(`^${key}:\\s*(\\[\\s*\\])?\\s*(#.*)?$`).test(l));
  if (head === -1) return `${trimmed}${trimmed ? "\n\n" : ""}${key}:\n${block.join("\n")}\n`;
  lines[head] = (lines[head] as string).replace(/\[\s*\]/, "").replace(/\s+$/, "");
  let end = lines.findIndex((l, i) => i > head && /^[A-Za-z_][\w-]*:/.test(l));
  if (end === -1) end = lines.length;
  // Comments and blank lines that introduce the next section stay with that section.
  while (end - 1 > head && ((lines[end - 1] as string).trim() === "" || (lines[end - 1] as string).startsWith("#"))) end--;
  lines.splice(end, 0, "", ...block);
  return `${lines.join("\n")}\n`;
}

function provisionalText(items: ProvisionalItem[]): string {
  return `${PROVISIONAL_HEADER}\n${stringify({ items }, YAML_OPTIONS)}`;
}

function take(id: string, libraryDir: string): { item: ProvisionalItem; rest: ProvisionalItem[] } {
  const items = loadProvisional(libraryDir);
  const item = items.find((i) => i.id === id);
  if (!item) throw new Error(`no provisional item "${id}"`);
  return { item, rest: items.filter((i) => i !== item) };
}

export interface PromoteOptions {
  en?: string | undefined;
  de?: string | undefined;
  date?: string;
}

/**
 * Approves a provisional item (with optionally edited en / de text) and moves it into
 * the main library. Returns the file it was written to, relative to the data directory.
 * Both files change or neither does.
 */
export function promote(libraryDir: string, id: string, opts: PromoteOptions = {}): string {
  const date = opts.date ?? new Date().toISOString().slice(0, 10);
  const { item, rest } = take(id, libraryDir);
  const edited: ProvisionalItem = { ...item, ...(opts.en != null ? { en: opts.en } : {}), ...(opts.de != null ? { de: opts.de } : {}) };
  const [rel, key] = targetOf(edited);
  const file = join(libraryDir, rel);
  const before = existsSync(file) ? readFileSync(file, "utf8") : "";
  const after = insertIntoSection(before, key, libraryEntry(edited), date);
  const placed = (parse(after) as Record<string, { id?: string }[] | undefined> | null)?.[key] ?? [];
  if (!placed.some((i) => i.id === id)) throw new Error(`could not place "${id}" under ${key}: in ${rel}`);
  writeFileSync(file, after, "utf8");
  try {
    writeFileSync(join(libraryDir, PROVISIONAL_FILE), provisionalText(rest), "utf8");
  } catch (err) {
    writeFileSync(file, before, "utf8");
    throw err;
  }
  return join("library", rel);
}

/** Drops a provisional item. */
export function reject(libraryDir: string, id: string): void {
  writeFileSync(join(libraryDir, PROVISIONAL_FILE), provisionalText(take(id, libraryDir).rest), "utf8");
}
