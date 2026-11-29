// Reads the German requirement of a posting: CEFR
// levels and German or English phrasing, returned as a level and a confidence.
//
// The text is cut into clauses (lines, sentences, comma or semicolon parts). In each
// clause that mentions the German language, the level word nearest to the mention
// sets the level: "fließend Englisch und gute Deutschkenntnisse" is B2, "fluent German
// and English" is C1. A clause that marks German as a wish ("von Vorteil", "a plus")
// gives a level that is not required. Of several mentions, the highest required level
// wins. Confidence says how clearly the wording names a level: a CEFR code is clear,
// "sehr gute Deutschkenntnisse" (B2 or C1 in practice) is not.

import { GERMAN_LEVELS, type GermanLevel } from "./search.ts";

export interface GermanRequirement {
  /** null when the posting names no German level. */
  level: GermanLevel | null;
  /** 0 to 1: how clearly the wording names the level. */
  confidence: number;
  /** false when German is only a wish ("von Vorteil", "a plus") or not named. */
  required: boolean;
  /** The clause the level was read from. */
  evidence: string | null;
}

interface Cue {
  pattern: RegExp;
  level: GermanLevel | "cefr";
  confidence: number;
}

// Order matters only for overlaps: a cue inside a longer one ("gute" in "sehr gute")
// is dropped.
const CUES: Cue[] = [
  { pattern: /\b[ABC][12]\b/gi, level: "cefr", confidence: 0.9 },
  { pattern: /muttersprach\p{L}*|native|mother tongue/giu, level: "native", confidence: 0.85 },
  { pattern: /verhandlungssicher\p{L}*|business[- ]fluent|business level/giu, level: "C1", confidence: 0.8 },
  { pattern: /flie(?:ß|ss)end\p{L}*|fluent(?:ly)?|fluency/giu, level: "C1", confidence: 0.8 },
  { pattern: /sehr gute?\p{L}*|exzellent\p{L}*|ausgezeichnet\p{L}*|hervorragend\p{L}*|excellent|very good|strong/giu, level: "C1", confidence: 0.5 },
  { pattern: /proficien(?:t|cy)/giu, level: "C1", confidence: 0.5 },
  { pattern: /\bgute?[nrs]?\b|\bgood\b|\bsolide?\p{L}*|\bsolid\b/giu, level: "B2", confidence: 0.7 },
  { pattern: /grundkenntnisse|\bbasic\b|\bbasis\p{L}*|erste\p{L}* kenntnisse/giu, level: "A2", confidence: 0.7 },
];

// The German language, not Germany or German customers.
const GERMAN = /\bgerman\b|\bdeutsch(?:kenntniss\p{L}*|sprachig\p{L}*)?\b|\bdeutsche[nr]? (?:sprach\p{L}*|kenntniss\p{L}*)/giu;
const WISH = /\b(?:von vorteil|wünschenswert|ein plus|a plus|is a bonus|nice[- ]to[- ]have|ideally|idealerweise|preferred|preferably|vorzugsweise|optional|willkommen)\b/iu;
const MAX_DISTANCE = 40;

const RANK: Record<GermanLevel, number> = Object.fromEntries(GERMAN_LEVELS.map((l, i) => [l, i])) as Record<GermanLevel, number>;

/** The German level the text asks for, or a null level when it names none. */
export function germanRequirement(text: string): GermanRequirement {
  const found: GermanRequirement[] = [];
  for (const clause of text.split(/\n|[.;!?](?:\s|$)|,\s/)) {
    const read = readClause(clause.trim());
    if (read) found.push(read);
  }
  const required = found.filter((f) => f.required);
  const pool = required.length > 0 ? required : found;
  const best = pool.reduce<GermanRequirement | null>(
    (a, b) => (a === null || RANK[b.level!] > RANK[a.level!] || (RANK[b.level!] === RANK[a.level!] && b.confidence > a.confidence) ? b : a),
    null,
  );
  return best ?? { level: null, confidence: 0, required: false, evidence: null };
}

/** True when the requirement is above `max` and stated clearly enough to filter on. */
export function exceedsLevel(r: GermanRequirement, max: GermanLevel): boolean {
  return r.required && r.level !== null && r.confidence >= 0.7 && RANK[r.level] > RANK[max];
}

function readClause(clause: string): GermanRequirement | null {
  const mentions = [...clause.matchAll(GERMAN)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
  if (mentions.length === 0) return null;

  const cues: { start: number; end: number; level: GermanLevel; confidence: number }[] = [];
  for (const cue of CUES) {
    for (const m of clause.matchAll(cue.pattern)) {
      const level = cue.level === "cefr" ? (m[0].toUpperCase() as GermanLevel) : cue.level;
      cues.push({ start: m.index, end: m.index + m[0].length, level, confidence: cue.confidence });
    }
  }
  const kept = cues.filter((c) => !cues.some((o) => o !== c && o.start <= c.start && o.end >= c.end && o.end - o.start > c.end - c.start));

  let best: { distance: number; level: GermanLevel; confidence: number } | null = null;
  for (const mention of mentions) {
    for (const cue of kept) {
      const distance = cue.start >= mention.end ? cue.start - mention.end : Math.max(0, mention.start - cue.end);
      if (distance > MAX_DISTANCE) continue;
      if (!best || distance < best.distance || (distance === best.distance && cue.confidence > best.confidence)) {
        best = { distance, level: cue.level, confidence: cue.confidence };
      }
    }
  }
  if (!best) return null;
  return { level: best.level, confidence: best.confidence, required: !WISH.test(clause), evidence: clause };
}
