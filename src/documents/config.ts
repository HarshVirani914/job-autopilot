// Reads documents.yml: which documents go with each application, under which upload
// name, in which language variant, and the order of the merged Anlagen PDF. An unreadable
// or invalid file stops the tool with an error naming the problem.

import { readFileSync } from "node:fs";

import { parse } from "yaml";
import { z } from "zod";

import { JD_ENUMS } from "../tailoring/application.ts";
import { errorMessage } from "../util/error.ts";

export const LANGUAGES = ["en", "de"] as const;
export type Language = (typeof LANGUAGES)[number];

export class DocumentsError extends Error {}

/** One value, or one per language. */
const perLanguage = z.union([
  z.string().min(1),
  z.object({ en: z.string().min(1).optional(), de: z.string().min(1).optional() }).refine((v) => v.en || v.de, "name en or de"),
]);
export type PerLanguage = z.infer<typeof perLanguage>;

const schema = z.object({
  documents: z
    .array(
      z.object({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lower-case letters, digits and hyphens"),
        from: z.enum(["documents", "application"]).default("documents"),
        file: perLanguage,
        name: perLanguage,
        when: z
          .object({
            role_types: z.array(z.enum(JD_ENUMS.roleType)).min(1).optional(),
            cover_letter: z.literal(true).optional(),
          })
          .default({}),
      }),
    )
    .min(1),
  anlagen: z.object({ name: perLanguage, order: z.array(z.string().min(1)).optional() }),
});

export interface DocumentRule {
  id: string;
  /** documents: a curated copy in the documents folder. application: built by the cv scripts in the job's folder. */
  from: "documents" | "application";
  file: PerLanguage;
  name: PerLanguage;
  /** Staged only for these role types; every role type when absent. */
  roleTypes: string[] | null;
  /** Staged only when the job takes a cover letter. */
  coverLetter: boolean;
}

export interface DocumentsConfig {
  documents: DocumentRule[];
  anlagenName: PerLanguage;
  /** Every document id, in the order they go into the merged PDF. */
  order: string[];
}

export function loadDocuments(path: string): DocumentsConfig {
  let doc: unknown;
  try {
    doc = parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new DocumentsError(`Cannot read the documents config ${path}: ${errorMessage(error)}`);
  }
  return parseDocuments(doc, (problem) => new DocumentsError(`The documents config ${path} is invalid: ${problem}`));
}

/** The rules a documents.yml document holds; throws what `invalid` makes of the first thing wrong with it. */
export function parseDocuments(doc: unknown, invalid: (problem: string) => DocumentsError): DocumentsConfig {
  const parsed = schema.safeParse(doc);
  if (!parsed.success) {
    throw invalid(parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
  }
  const d = parsed.data;

  const ids = d.documents.map((r) => r.id);
  const duplicate = ids.find((id, i) => ids.indexOf(id) !== i);
  if (duplicate) throw invalid(`document ${duplicate} is listed twice`);
  for (const r of d.documents) {
    for (const name of values(r.name)) if (!safeName(name)) throw invalid(`document ${r.id}: name "${name}" must be a plain .pdf file name`);
    if (r.from === "application" && typeof r.file !== "string") throw invalid(`document ${r.id}: a built document has one file, not one per language`);
  }
  for (const name of values(d.anlagen.name)) if (!safeName(name)) throw invalid(`anlagen: name "${name}" must be a plain .pdf file name`);

  // The merged PDF must hold every document, so none is dropped on a single-slot portal.
  const order = d.anlagen.order ?? ids;
  const unknown = order.filter((id) => !ids.includes(id));
  if (unknown.length > 0) throw invalid(`anlagen.order names unknown documents: ${unknown.join(", ")}`);
  const repeated = order.find((id, i) => order.indexOf(id) !== i);
  if (repeated) throw invalid(`anlagen.order names ${repeated} twice`);
  const missing = ids.filter((id) => !order.includes(id));
  if (missing.length > 0) throw invalid(`anlagen.order leaves out ${missing.join(", ")}; list every document`);

  return {
    documents: d.documents.map((r) => ({
      id: r.id,
      from: r.from,
      file: r.file,
      name: r.name,
      roleTypes: r.when.role_types ?? null,
      coverLetter: r.when.cover_letter === true,
    })),
    anlagenName: d.anlagen.name,
    order,
  };
}

/**
 * The value for `language`: the variant in that language, else the first one listed.
 * `language` in the result is null for a single value.
 */
export function pick(value: PerLanguage, language: Language): { value: string; language: Language | null } {
  if (typeof value === "string") return { value, language: null };
  const own = value[language];
  if (own) return { value: own, language };
  for (const l of Object.keys(value) as Language[]) {
    const v = value[l];
    if (v) return { value: v, language: l };
  }
  throw new Error("A per-language value has no variant.");
}

function values(value: PerLanguage): string[] {
  return typeof value === "string" ? [value] : Object.values(value).filter((v): v is string => typeof v === "string");
}

function safeName(name: string): boolean {
  return /^[^/\\]+\.pdf$/i.test(name) && !name.startsWith(".");
}
