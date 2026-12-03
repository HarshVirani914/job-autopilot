// Gives the acceptance run's fictional user the curated documents its documents.yml names:
// a one-page placeholder PDF for each one missing from the scratch folder, because
// preflight refuses a run with a rule that lacks its document. Never writes over a file.
// Usage: node src/acceptance/curated.ts <scratch user data directory>

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { PDFDocument } from "pdf-lib";

import { loadDocuments } from "../documents/config.ts";

const data = process.argv[2];
if (!data) throw new Error("Usage: node src/acceptance/curated.ts <scratch user data directory>");

const blank = await PDFDocument.create();
blank.addPage();
const bytes = await blank.save();

for (const rule of loadDocuments(join(data, "documents.yml")).documents) {
  if (rule.from !== "documents") continue;
  for (const file of typeof rule.file === "string" ? [rule.file] : Object.values(rule.file)) {
    const path = join(data, "documents", file);
    if (existsSync(path)) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
}
