// The PDFs written for one job, for the user to open: the list from the job's application
// folder and one file's bytes. Owns those two commands and the rule that only a PDF directly
// inside that folder is served; it changes nothing.

import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { reading, type Command, type Places } from "./command.ts";
import { Refusal } from "./refusal.ts";
import { jobRecord } from "./stages.ts";
import { applicationFor, applyingPlaces } from "./work/tailor.ts";

const PDF = /^[\w.-]+\.pdf$/i;
const order = (name: string): number => (name === "cv.pdf" ? 0 : name === "cover-letter.pdf" ? 1 : 2);

/** The real paths of the job's PDFs by name, the CV and the letter first; none before it is tailored. */
function pdfsOf(db: DatabaseSync, places: Places, jobId: string): Map<string, string> {
  jobRecord(db, jobId);
  const folder = applicationFor(db, jobId)?.folder;
  if (!folder) return new Map();
  const base = join(applyingPlaces(places).paths.dataDir, "applications");
  let dir: string;
  let names: string[];
  try {
    dir = realpathSync(join(base, folder));
    if (dirname(dir) !== realpathSync(base)) return new Map();
    names = readdirSync(dir);
  } catch {
    return new Map();
  }
  const found = new Map<string, string>();
  for (const name of names.filter((n) => PDF.test(n)).sort((a, b) => order(a) - order(b) || a.localeCompare(b))) {
    const real = realpathSync(join(dir, name));
    // A link that leads elsewhere is not the job's document.
    if (dirname(real) === dir && statSync(real).isFile()) found.set(name, real);
  }
  return found;
}

const jobId = z.string().regex(/^job-\d+$/, "a job id, such as job-3");

export const JOB_DOCUMENT_COMMANDS: readonly Command[] = [
  reading({
    name: "list_job_documents",
    title: "A job's documents",
    description: "The PDFs written for a job: its CV, its cover letter and any other in its application folder.",
    givenBy: "user",
    input: z.strictObject({ job_id: jobId }),
    output: z.strictObject({ files: z.array(z.strictObject({ file: z.string(), bytes: z.number().int() })) }),
    handle: (db, input, places) => ({ files: [...pdfsOf(db, places, input.job_id)].map(([file, path]) => ({ file, bytes: statSync(path).size })) }),
  }),
  reading({
    name: "get_job_document",
    title: "Open a job's document",
    description: "One of the PDFs written for a job, as base64.",
    givenBy: "user",
    input: z.strictObject({ job_id: jobId, file: z.string().trim().min(1).max(200) }),
    output: z.strictObject({ file: z.string(), content: z.string() }),
    handle: (db, input, places) => {
      const path = pdfsOf(db, places, input.job_id).get(input.file);
      if (!path) throw new Refusal(`${input.job_id} has no document ${input.file}.`);
      return { file: input.file, content: readFileSync(path).toString("base64") };
    },
  }),
];
