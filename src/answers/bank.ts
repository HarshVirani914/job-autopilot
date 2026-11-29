// The answer bank: the user's approved answers.yml, looked up by screening question.
// Owns matching (exact, then normalised) and the optional-diversity fallback. It does not
// write answers or record them (provenance.ts) and never invents one.
//
// The file is read on every lookup, so a saved answer applies without a restart.

import { readFileSync } from "node:fs";

import { parse } from "yaml";
import { errorMessage } from "../util/error.ts";

/** Thrown for an unreadable or invalid answers.yml or profile; the tools report it as a tool error. */
export class AnswersError extends Error {}

/** One approved answer with the question wordings it covers. */
export interface AnswerEntry {
  id: string;
  questions: string[];
  answer: string;
}

/** How a question matched an entry: identical wording, or identical once normalised. */
export type AnswerMatch = "exact" | "normalised";

/** Confidence of each kind of resolution; story cards and documents carry the agent's own. */
export const CONFIDENCE = { exact: 1, normalised: 0.9, rule: 1, profile: 1 } as const;

/** The answer given to an optional diversity question the bank does not cover. */
export const PREFER_NOT_TO_SAY = "Prefer not to say";
/** The `ref` recorded for an answer given by the optional-diversity rule. */
export const DIVERSITY_RULE = "optional-diversity";

/**
 * The result of a lookup. A question no entry words is unknown, not an error: the agent
 * writes its own answer. The user's entries win for every question they cover, demographic
 * ones included, whether or not the form requires them. Only an optional diversity question
 * the bank does not cover falls back to "Prefer not to say"; a required one stays unknown.
 */
export type Lookup =
  | { status: "answered"; answer: string; source: "answers"; ref: string; match: AnswerMatch; confidence: number; reason: null }
  | { status: "answered"; answer: string; source: "rule"; ref: typeof DIVERSITY_RULE; match: null; confidence: number; reason: null }
  | { status: "unknown"; answer: null; source: null; ref: null; match: null; confidence: null; reason: string };

/** Why a question is unknown, worded as instructions to the agent. */
export const UNKNOWN_REASON =
  "No entry in answers.yml has this wording. Write the answer yourself from the user's facts (an answers.yml entry that asks the same in other words or another language, the personal fields, the staged letter text) and record it with source written; flag the job only when the question is required and nothing you were given answers it.";

/** Reads and validates answers.yml; throws AnswersError on a bad file, a repeated id or ambiguous wordings. */
export function loadAnswers(path: string): AnswerEntry[] {
  let doc: unknown;
  try {
    doc = parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new AnswersError(`Cannot read answers from ${path}: ${errorMessage(error)}`);
  }
  const list = typeof doc === "object" && doc !== null ? (doc as Record<string, unknown>)["answers"] : undefined;
  if (!Array.isArray(list)) throw new AnswersError(`${path} needs an answers list (answers: [] when empty).`);

  const entries: AnswerEntry[] = [];
  const ids = new Set<string>();
  const variants = new Map<string, { id: string; question: string }>();
  list.forEach((raw: unknown, i) => {
    const e = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    const id = e["id"];
    if (typeof id !== "string" || id.trim() === "") throw new AnswersError(`answers[${i}] needs an id.`);
    const at = `answers[${i}] (${id})`;
    if (ids.has(id)) throw new AnswersError(`${at}: id ${id} is used twice.`);
    ids.add(id);
    const questions = e["questions"];
    if (!Array.isArray(questions) || questions.length === 0) throw new AnswersError(`${at} needs at least one question.`);
    if (!questions.every((q): q is string => typeof q === "string" && normalise(q) !== "")) {
      throw new AnswersError(`${at}: every question must be non-empty text.`);
    }
    const answer = e["answer"];
    if (!((typeof answer === "string" && answer.trim() !== "") || typeof answer === "number" || typeof answer === "boolean")) {
      throw new AnswersError(`${at} needs an answer.`);
    }
    for (const question of questions) {
      const key = compact(question);
      const other = variants.get(key);
      if (other && other.id !== id) {
        throw new AnswersError(
          `answers.yml is ambiguous: "${question}" in ${id} matches "${other.question}" in ${other.id} once normalised.`,
        );
      }
      variants.set(key, { id, question });
    }
    entries.push({ id, questions, answer: String(answer) });
  });
  return entries;
}

/** Answers `question` from the bank, or by the diversity rule when it is optional. */
export function lookupAnswer(entries: AnswerEntry[], question: string, required: boolean): Lookup {
  const asked = question.trim();
  const exact = entries.find((e) => e.questions.some((q) => q.trim() === asked));
  if (exact) return answered(exact, "exact");
  const key = compact(question);
  const normalised = entries.find((e) => e.questions.some((q) => compact(q) === key));
  if (normalised) return answered(normalised, "normalised");
  if (!required && isDiversityQuestion(question)) {
    return {
      status: "answered",
      answer: PREFER_NOT_TO_SAY,
      source: "rule",
      ref: DIVERSITY_RULE,
      match: null,
      confidence: CONFIDENCE.rule,
      reason: null,
    };
  }
  return { status: "unknown", answer: null, source: null, ref: null, match: null, confidence: null, reason: UNKNOWN_REASON };
}

function answered(entry: AnswerEntry, match: AnswerMatch): Lookup {
  return { status: "answered", answer: entry.answer, source: "answers", ref: entry.id, match, confidence: CONFIDENCE[match], reason: null };
}

/** Form markers that say whether a field is required; they do not change the question. */
const MARKERS = /\((?:optional|required|pflichtfeld|freiwillig)\)|\*/giu;

/**
 * The question without what forms vary: case, accents and umlauts, ß, punctuation,
 * spacing and required/optional markers.
 */
export function normalise(text: string): string {
  return text
    .replace(MARKERS, " ")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/ß/g, "ss")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** The normalised question without spaces, so "Deutsch-Kenntnisse" matches "Deutschkenntnisse". */
export function compact(text: string): string {
  return normalise(text).replace(/ /g, "");
}

/** Word starts that mark a demographic question (equal-opportunity and German forms). */
const DIVERSITY_STEMS = [
  "gender",
  "sex",
  "ethnic",
  "race",
  "racial",
  "hispanic",
  "latino",
  "disab",
  "handicap",
  "veteran",
  "transgender",
  "pronoun",
  "lgbt",
  "diversit",
  "geschlecht",
  "behinder",
  "schwerbehinder",
  "gleichgestellt",
];

/** Whether the question asks about gender, ethnicity, disability or another equal-opportunity matter. */
export function isDiversityQuestion(question: string): boolean {
  return normalise(question)
    .split(" ")
    .some((word) => DIVERSITY_STEMS.some((stem) => word.startsWith(stem)));
}
