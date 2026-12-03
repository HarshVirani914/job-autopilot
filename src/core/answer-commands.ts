// The user's answer bank in the core: its entries, the questions waiting for an answer and the
// one command that saves one. Owns those two commands; only the user saves.

import { z } from "zod";

import { loadAnswers, lookupAnswer } from "../answers/bank.ts";
import { SaveError, saveAnswer } from "../answers/save.ts";
import { errorMessage } from "../util/error.ts";
import { attemptOf } from "./attempts.ts";
import { changing, reading, type Command, type Places } from "./command.ts";
import { userPaths } from "./facts.ts";
import { environmentOf } from "./preflight/preflight.ts";
import { Refusal } from "./refusal.ts";
import { Settings } from "../settings/store.ts";

function bankPath(places: Places): string {
  const settings = Settings.open(places.dataDir);
  try {
    return userPaths(places.dataDir, environmentOf(places, settings)).answersPath;
  } finally {
    settings.close();
  }
}

function bank(path: string): ReturnType<typeof loadAnswers> {
  try {
    return loadAnswers(path);
  } catch (error) {
    throw new Refusal(errorMessage(error));
  }
}

const entry = z.strictObject({ id: z.string(), questions: z.array(z.string()), answer: z.string() });
const pending = z.strictObject({ question: z.string(), jobs: z.array(z.string()) });

export const ANSWER_COMMANDS: readonly Command[] = [
  reading({
    name: "list_answers",
    title: "Screening answers",
    description: "The user's answer bank, and the required questions it lacks on the jobs that wait for the user.",
    givenBy: "both",
    input: z.strictObject({}),
    output: z.strictObject({ answers: z.array(entry), pending: z.array(pending) }),
    handle: (db, _input, places) => {
      const entries = bank(bankPath(places));
      const asked = new Map<string, string[]>();
      for (const { number } of db.prepare("SELECT number FROM core_jobs WHERE state = 'needs_you' ORDER BY number").all() as { number: number }[]) {
        for (const question of attemptOf(db, `job-${number}`).unanswered) {
          if (lookupAnswer(entries, question, true).status !== "answered") asked.set(question, [...(asked.get(question) ?? []), `job-${number}`]);
        }
      }
      return { answers: entries.map(({ id, questions, answer }) => ({ id, questions, answer })), pending: [...asked].map(([question, jobs]) => ({ question, jobs })) };
    },
  }),
  changing({
    name: "save_answer",
    title: "Save an answer",
    description: "Save your answer to a screening question into answers.yml: as a new entry, or with id as another wording of that entry. Hand the waiting job back afterwards.",
    givenBy: "user",
    input: z.strictObject({ question: z.string().trim().min(1).max(500), answer: z.string().trim().max(5000), id: z.string().trim().max(80).optional() }),
    output: z.strictObject({ id: z.string(), created: z.boolean() }),
    before: (places) => bankPath(places),
    handle: (_change, input, path) => {
      try {
        return saveAnswer(path, input);
      } catch (error) {
        if (error instanceof SaveError) throw new Refusal(error.message);
        throw error;
      }
    },
  }),
];
