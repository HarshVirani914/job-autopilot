// Preflight check: every curated copy documents.yml names, in every language variant, is a
// file in the documents folder. Documents the CV build writes are not looked for, since they
// do not exist before a job is tailored.

import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

import { loadDocuments, type DocumentsConfig } from "../../documents/config.ts";
import type { Check } from "./check.ts";

export const curatedDocuments: Check = {
  name: "curated documents",
  required: true,
  fix: "Upload each named file on the Documents page, or put it in the documents folder when nothing was imported; or remove its rule.",
  run({ paths }) {
    let config: DocumentsConfig;
    try {
      config = loadDocuments(paths.documentsConfigPath);
    } catch {
      throw new Error("Not looked for: the documents config cannot be read.");
    }
    const missing = config.documents
      .filter((rule) => rule.from === "documents")
      .flatMap((rule) => (typeof rule.file === "string" ? [rule.file] : Object.values(rule.file)).map((file) => ({ rule: rule.id, file })))
      .filter(({ file }) => !existsSync(join(paths.documentsDir, file)) || !statSync(join(paths.documentsDir, file)).isFile());
    if (missing.length > 0) throw new Error(`Rules without their document: ${missing.map((m) => `${m.rule}: ${m.file}`).join(", ")}, looked for in ${paths.documentsDir}`);
  },
};
