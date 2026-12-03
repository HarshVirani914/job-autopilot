// Saves the user's own answer to a screening question into their answer bank, answers.yml.
// Owns that one edit of the file; it never writes an answer the user did not give.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMap, isSeq, parseDocument } from "yaml";

import { errorMessage } from "../util/error.ts";
import { loadAnswers, lookupAnswer } from "./bank.ts";

/** Why an answer was not saved; status is the HTTP status a server answers with. */
export class SaveError extends Error {
  override name = "SaveError";
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface SaveAnswerInput {
  question: string;
  answer: string;
  /** An existing entry to add the question to as a new variant; otherwise a new entry (id from the question, or this id). */
  id?: string;
}

/**
 * Saves the user's answer to a flagged question into answers.yml: as a new variant of an
 * existing entry (the entry's answer is kept) or as a new entry. Comments and the other
 * entries stay as they are; the result must load as a valid answer bank, or nothing is
 * written. The file is rewritten in place, so links and permissions on it stay as they are.
 */
export function saveAnswer(answersPath: string, input: SaveAnswerInput): { id: string; created: boolean } {
  const question = input.question.trim();
  const answer = input.answer.trim();
  if (question === "") throw new SaveError(400, "The question is empty.");
  const entries = loadAnswers(answersPath);
  if (lookupAnswer(entries, question, true).status === "answered") {
    throw new SaveError(409, `answers.yml already answers "${question}".`);
  }
  const doc = parseDocument(readFileSync(answersPath, "utf8"));
  const list = doc.get("answers", true);
  if (!isSeq(list)) throw new SaveError(409, `${answersPath} needs an answers list.`);
  let id = input.id?.trim() ?? "";
  let created = false;
  const existing = id ? list.items.find((it) => isMap(it) && it.get("id") === id) : undefined;
  if (existing && isMap(existing)) {
    const qs = existing.get("questions", true);
    if (!isSeq(qs)) throw new SaveError(409, `Entry ${id} has no questions list.`);
    qs.add(doc.createNode(question));
  } else {
    if (answer === "") throw new SaveError(400, "The answer is empty.");
    if (!id) id = uniqueId(question, new Set(entries.map((e) => e.id)));
    else if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new SaveError(400, "An id is lower-case letters, digits and dashes.");
    list.flow = false;
    list.add(doc.createNode({ id, questions: [question], answer }));
    created = true;
  }
  const text = doc.toString({ lineWidth: 0, defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN" });
  const check = mkdtempSync(join(tmpdir(), "autopilot-answers-"));
  try {
    writeFileSync(join(check, "answers.yml"), text);
    loadAnswers(join(check, "answers.yml"));
  } catch (error) {
    throw new SaveError(409, `Not saved: ${errorMessage(error)}`);
  } finally {
    rmSync(check, { recursive: true, force: true });
  }
  writeFileSync(answersPath, text);
  return { id, created };
}

function uniqueId(question: string, taken: Set<string>): string {
  const base =
    question
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/ß/g, "ss")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/g, "") || "answer";
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}
