// The user's CV data, read from the user data directory (ADR 0001): the profile, the
// approved library and story cards, and the selection and synonym config. One CvData is
// made per command; it reads each file once.
//
// Ported from the owner's Resumes repository (cv/lib/library.mjs, cv/lib/match.mjs and
// loadProfile from cv/lib/resolve.mjs; MIT, see README).

import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

import { loadProvisional, storyName } from "./provisional.ts";
import type { LibraryItem, Profile, SelectionConfig, StoryCard, StoryDisplay, TextRef } from "./types.ts";
import { loadYaml } from "./yaml.ts";

export interface Library {
  items: Map<string, LibraryItem>;
  /** Story id to the display block of library/bullets/{story}.yml. */
  display: Map<string, StoryDisplay>;
  /** Confirmed story cards by id. */
  stories: Map<string, StoryCard>;
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whole-term match: not preceded or followed by a letter or digit. */
export function hasTerm(text: string, term: string): boolean {
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])${esc(term.toLowerCase())}(?=$|[^\\p{L}\\p{N}])`, "u");
  return re.test(text.toLowerCase());
}

/** Replaces {slot} placeholders; throws on a slot left unfilled. */
export function fillSlots(text: string, slots: Record<string, unknown> = {}, where = ""): string {
  const out = text.replace(/\{(\w+)\}/g, (m, k: string) => (slots[k] != null ? String(slots[k]) : m));
  const left = out.match(/\{\w+\}/g);
  if (left) throw new Error(`${where}: unfilled slot(s) ${left.join(", ")}`);
  return out;
}

export class CvData {
  readonly dataDir: string;
  #profile: Profile | null = null;
  #library: Library | null = null;
  #configs = new Map<string, unknown>();
  #synonyms: { groups: string[][]; of: Map<string, string[]> } | null = null;
  #vocabulary: string[] | null = null;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  get profilePath(): string {
    return join(this.dataDir, "profile", "personal_profile.yml");
  }
  get libraryDir(): string {
    return join(this.dataDir, "library");
  }
  get storiesDir(): string {
    return join(this.dataDir, "stories");
  }

  profile(): Profile {
    if (!this.#profile) {
      if (!existsSync(this.profilePath)) throw new Error(`no profile at ${this.profilePath} (copy examples/user-data to start one)`);
      this.#profile = loadYaml(this.profilePath) as Profile;
    }
    return this.#profile;
  }

  config(name: "selection"): SelectionConfig;
  config(name: "synonyms"): { groups: string[][] };
  config(name: string): unknown {
    if (!this.#configs.has(name)) this.#configs.set(name, loadYaml(join(this.dataDir, "config", `${name}.yml`)));
    return this.#configs.get(name);
  }

  /** The approved library, the provisional items and the confirmed story cards. */
  library(): Library {
    if (this.#library) return this.#library;
    const items = new Map<string, LibraryItem>();
    const display = new Map<string, StoryDisplay>();
    const add = (kind: string, story: string | null, it: Record<string, unknown>): void => {
      const id = String(it["id"]);
      if (items.has(id)) throw new Error(`library: duplicate id "${id}"`);
      const angles = (it["angles"] as string[] | undefined) ?? (it["angle"] ? [String(it["angle"])] : []);
      items.set(id, { kind, story, angles, ...it, id } as LibraryItem);
    };
    const yml = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".yml")).sort() : []);

    const bulletDir = join(this.libraryDir, "bullets");
    for (const f of yml(bulletDir)) {
      const story = basename(f, ".yml");
      const d = (loadYaml(join(bulletDir, f)) ?? {}) as { display?: StoryDisplay; bullets?: Record<string, unknown>[] };
      if (d.display) display.set(story, d.display);
      for (const b of d.bullets ?? []) add("bullet", story, b);
    }
    const summaries = join(this.libraryDir, "summaries.yml");
    const s = (existsSync(summaries) ? loadYaml(summaries) ?? {} : {}) as { headlines?: Record<string, unknown>[]; summaries?: Record<string, unknown>[] };
    for (const h of s.headlines ?? []) add("headline", null, h);
    for (const h of s.summaries ?? []) add("summary", null, h);
    const blocks = join(this.libraryDir, "cover-letter-blocks.yml");
    const l = (existsSync(blocks) ? loadYaml(blocks) ?? {} : {}) as Record<string, Record<string, unknown>[] | null>;
    for (const [kind, list] of Object.entries(l)) for (const it of list ?? []) add(`letter-${kind}`, (it["story"] as string | undefined) ?? null, it);

    // Provisional items: proposed for one application only. Never approved; check-truth
    // accepts one only in the application named by for_app.
    for (const it of loadProvisional(this.libraryDir)) {
      const { kind, ...rest } = it;
      add(kind, it.story ?? null, { ...rest, approved: false, provisional: true });
    }

    const stories = new Map<string, StoryCard>();
    for (const f of yml(this.storiesDir)) {
      const d = loadYaml(join(this.storiesDir, f)) as StoryCard | null;
      // An unconfirmed card feeds nothing until the user has checked it.
      if (d?.confirmed !== true) continue;
      stories.set(d.id, d);
    }
    this.#library = { items, display, stories };
    return this.#library;
  }

  /**
   * A content reference as text in `lang`:
   *   "plain string"                      itself (legacy content)
   *   { lib: id } / { lib: [id1, id2] }   library text, several joined with a space
   *   { lib: id, text: "edited" }         the edited text (check-truth checks it)
   *   { ..., slots: { city: "München" } } placeholders filled
   */
  textOf(ref: TextRef | null | undefined, lang: string, where = ""): string {
    if (ref == null) return "";
    if (typeof ref === "string") return ref;
    const { items } = this.library();
    const ids = Array.isArray(ref.lib) ? ref.lib : [ref.lib];
    let text = ref.text;
    if (text == null) {
      text = ids
        .map((id) => {
          const it = items.get(id);
          if (!it) throw new Error(`${where}: unknown library id "${id}"`);
          const t = (it as unknown as Record<string, unknown>)[lang];
          if (!t) throw new Error(`${where}: library id "${id}" has no "${lang}" text`);
          return String(t).trim();
        })
        .join(" ");
    }
    return fillSlots(text, ref.slots, where);
  }

  // ---- term matching with synonym groups (config/synonyms.yml) ----

  #syn(): { groups: string[][]; of: Map<string, string[]> } {
    if (!this.#synonyms) {
      const groups = (this.config("synonyms").groups ?? []).map((g) => g.map((t) => String(t).toLowerCase()));
      const of = new Map<string, string[]>();
      for (const g of groups) for (const t of g) of.set(t, g);
      this.#synonyms = { groups, of };
    }
    return this.#synonyms;
  }

  /** A term plus all its synonyms. */
  expand(term: string): string[] {
    const t = term.toLowerCase();
    return this.#syn().of.get(t) ?? [t];
  }

  hasConcept(text: string, term: string): boolean {
    return this.expand(term).some((t) => hasTerm(text, t));
  }

  /** Maps each synonym to its group's first term, longest first: for allowed-edit checks. */
  canonicalize(text: string): string {
    let out = ` ${text.toLowerCase()} `;
    const pairs: [string, string][] = [];
    for (const g of this.#syn().groups) for (const t of g.slice(1)) pairs.push([t, g[0] as string]);
    pairs.sort((a, b) => b[0].length - a[0].length);
    for (const [from, to] of pairs) {
      out = out.replace(new RegExp(`(^|[^\\p{L}\\p{N}])${esc(from)}(?=$|[^\\p{L}\\p{N}])`, "gu"), `$1${to}`);
    }
    return out.trim();
  }

  /** Every skill in profile.skills. */
  skillInventory(): string[] {
    return Object.values(this.profile().skills ?? {}).flat().map(String);
  }

  /** The terms we know how to match: angle keywords, synonyms, profile skills, story tools. */
  vocabulary(): string[] {
    if (this.#vocabulary) return this.#vocabulary;
    const sel = this.config("selection");
    const v = new Set<string>();
    for (const list of Object.values(sel.angle.keywords)) for (const t of list) v.add(t.toLowerCase());
    for (const g of this.#syn().groups) for (const t of g) v.add(t);
    for (const s of this.skillInventory()) {
      v.add(s.toLowerCase());
      const short = s.replace(/\s*\(.*\)$/, "").replace(/\s+\d.*$/, "").trim().toLowerCase();
      if (short.length > 1) v.add(short);
    }
    for (const st of this.library().stories.values()) for (const p of st.parts ?? []) for (const t of p.tools ?? []) v.add(t.toLowerCase());
    this.#vocabulary = [...v].filter((t) => t.length > 1);
    return this.#vocabulary;
  }

  /** Known terms that occur in a piece of JD text. */
  termsIn(text: string): string[] {
    return this.vocabulary().filter((t) => hasTerm(text, t));
  }

  /** All approved library text and story facts, for "does the user have this" checks. */
  factBaseText(): string {
    const { items, stories } = this.library();
    const parts: string[] = [];
    for (const it of items.values()) if (it.approved) parts.push(it.en ?? "", it.de ?? "");
    for (const s of stories.values()) {
      parts.push(s.what_i_did ?? "");
      for (const p of s.parts ?? []) parts.push(p.what_i_did ?? "", (p.tools ?? []).join(", "));
    }
    return parts.join("\n");
  }

  /**
   * The story card an experience entry's bullets come from: the selection config's
   * `story`, else the profile entry's `story`, else a story with the entry's own id. A
   * story may be named as its card's path ("stories/techstaunch.yml"): its bare name counts.
   */
  experienceStory(ref: string, configured?: string): string {
    if (configured) return storyName(configured);
    const own = this.profile().experience?.find((e) => e.id === ref)?.story;
    return own ? storyName(own) : ref;
  }
}
