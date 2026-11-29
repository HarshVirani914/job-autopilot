// Document staging per job (spec user stories 31 to 34 and 76): for a released job,
// copy the uploads documents.yml picks for its role type and language into the job's
// own staging folder, merge them into one Anlagen PDF in the configured order for
// portals with a single upload slot, and read the approved letter text for portals
// with a text field. The staging folder is the only place the browser container gets
// files from, so only two kinds of file are ever staged: the CV and letter the
// CV build wrote into the job's application folder, and curated copies from the
// documents folder. A path that leaves either folder, through ".." or a link, is
// refused, and nothing is staged until every document has been checked.

import { dataPaths } from "../config/data-dir.ts";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { PDFDocument } from "pdf-lib";

import { decryptPdf } from "./decrypt.ts";

import { StateError, type RunStore } from "../pipeline/store.ts";
import { DocumentsError, loadDocuments, pick, type Language } from "./config.ts";
import { letterText, type LetterText } from "./letter.ts";
import { errorMessage } from "../util/error.ts";

export interface StagingConfig {
  /** documents.yml: the upload rules. */
  configPath: string;
  /** The curated documents folder (mounted read-only in the pipeline container). */
  documentsDir: string;
  /** Where each job's uploads are staged, one folder per job id; shared with the browser container. */
  stagingDir: string;
}

export const defaultStagingConfig: StagingConfig = {
  configPath: dataPaths({}).documentsConfigPath,
  documentsDir: dataPaths({}).documentsDir,
  stagingDir: "runs/staging",
};

export interface StagedDocument {
  id: string;
  /** The upload file name, as the employer sees it. */
  name: string;
  /** The staged copy. */
  path: string;
  from: "documents" | "application";
  /** The source: relative to the documents folder, or to the user data directory for a built document. */
  source: string;
  /** The language variant staged; null when the document has one file for every language. */
  language: Language | null;
  pages: number;
  bytes: number;
}

export interface Staging {
  jobId: string;
  /** The job's staging folder. */
  folder: string;
  /** The job's CV language, which picks every language variant. */
  language: Language;
  roleType: string;
  /** In documents.yml's list order. */
  documents: StagedDocument[];
  /** Documents whose rule leaves them out for this job, with why. */
  skipped: { id: string; reason: string }[];
  /**
   * Curated documents that are missing from the documents folder: left out, not a failure
   * (a missing cv or cover letter, built for the job, still fails). If the portal asks for
   * one of them, the job is flagged needs-you with the document named.
   */
  warnings?: string[];
  /** Every staged document merged in anlagen.order, for a portal with one upload slot. */
  anlagen: { name: string; path: string; pages: number; order: string[] };
  /** The approved letter as text, for a portal with a text field; null when the job takes no letter. */
  letter: LetterText | null;
}

/** The record of a job's staging, written beside its uploads. */
const MANIFEST = "staging.json";

/** States in which a job's uploads may be staged: released for applying, or being applied to. */
const STAGEABLE = ["released", "applying", "needs-you"];

export async function stageDocuments(store: RunStore, config: StagingConfig & { dataDir: string }, jobId: string): Promise<Staging> {
  const run = store.lookup.runningIn("tailoring", "applying");
  const state = store.jobs.jobState(jobId);
  if (!state) throw new StateError(`Job ${jobId} is not in run ${run.id}.`);
  if (!STAGEABLE.includes(state)) {
    throw new StateError(`Job ${jobId} is ${state}; documents are staged only for a job released for applying (${STAGEABLE.join(", ")}).`);
  }
  const draft = store.drafts.draft(jobId);
  const fm = draft?.frontMatter;
  if (!draft || !fm) throw new StateError(`Job ${jobId} has no recorded draft to stage documents from.`);
  const language: Language = fm["cv_lang"] === "de" ? "de" : "en";
  const roleType = String(fm["role_type"] ?? "unknown");
  const coverLetter = fm["cover_letter"] !== false;

  const rules = loadDocuments(config.configPath);
  const appFolder = join("applications", draft.app);
  const appDir = join(config.dataDir, appFolder);

  // Check every document before anything is written.
  const picked: (Omit<StagedDocument, "path"> & { file: string; pdf: PDFDocument })[] = [];
  const skipped: Staging["skipped"] = [];
  const warnings: string[] = [];
  for (const rule of rules.documents) {
    if (rule.coverLetter && !coverLetter) {
      skipped.push({ id: rule.id, reason: "the job takes no cover letter" });
      continue;
    }
    if (rule.roleTypes && !rule.roleTypes.includes(roleType)) {
      skipped.push({ id: rule.id, reason: `only for role types ${rule.roleTypes.join(", ")} (this job: ${roleType})` });
      continue;
    }
    const file = pick(rule.file, language);
    const name = pick(rule.name, language).value;
    const where =
      rule.from === "application"
        ? { root: appDir, label: `the application folder ${appFolder}`, hint: "; run build for the job" }
        : { root: config.documentsDir, label: "the documents folder", hint: "" };
    const path = inside(rule.id, file.value, where.root, where.label, where.hint, rule.from === "documents");
    if (path === null) {
      const warning = `Document ${rule.id}: ${file.value} is not found in ${where.label}; left out of the upload.`;
      skipped.push({ id: rule.id, reason: `${file.value} is not in the documents folder` });
      warnings.push(warning);
      continue;
    }
    const bytes = readFileSync(path);
    let pdf: PDFDocument;
    try {
      pdf = await loadPdf(rule.id, file.value, bytes);
    } catch (error) {
      // #78: a curated document that cannot be read is left out with a warning; a built one fails the job.
      if (rule.from !== "documents" || !(error instanceof DocumentsError)) throw error;
      skipped.push({ id: rule.id, reason: `${file.value} cannot be read as a PDF` });
      warnings.push(`${error.message}; left out of the upload.`);
      continue;
    }
    picked.push({
      id: rule.id,
      name,
      from: rule.from,
      source: rule.from === "application" ? `${appFolder}/${file.value}` : file.value,
      language: file.language,
      pages: pdf.getPageCount(),
      bytes: bytes.length,
      file: path,
      pdf,
    });
  }
  const anlagenName = pick(rules.anlagenName, language).value;
  const names = [...picked.map((d) => d.name), anlagenName, MANIFEST];
  const clash = names.find((n, i) => names.indexOf(n) !== i);
  if (clash) throw new DocumentsError(`Two staged files of job ${jobId} would both be named ${clash}; give them different names in ${config.configPath}.`);

  const letter = coverLetter ? letterText(join(appDir, "cover-letter.html")) : null;

  // Merge in the configured order.
  const order = rules.order.filter((id) => picked.some((d) => d.id === id));
  const merged = await PDFDocument.create({ updateMetadata: false });
  for (const id of order) {
    const doc = picked.find((d) => d.id === id)!.pdf;
    for (const page of await merged.copyPages(doc, doc.getPageIndices())) merged.addPage(page);
  }
  const anlagenBytes = await merged.save();

  // Write into a fresh folder, then put it in place of the job's previous staging.
  const stagingDir = resolve(config.stagingDir);
  const folder = join(stagingDir, jobId);
  mkdirSync(stagingDir, { recursive: true });
  const temp = mkdtempSync(join(stagingDir, `.${jobId}-`));
  try {
    const documents: StagedDocument[] = picked.map(({ file, pdf: _pdf, ...d }) => {
      copyFileSync(file, join(temp, d.name));
      return { ...d, path: join(folder, d.name) };
    });
    writeFileSync(join(temp, anlagenName), anlagenBytes);
    const staging: Staging = {
      jobId,
      folder,
      language,
      roleType,
      documents,
      skipped,
      warnings,
      anlagen: { name: anlagenName, path: join(folder, anlagenName), pages: merged.getPageCount(), order },
      letter,
    };
    writeFileSync(join(temp, MANIFEST), `${JSON.stringify(staging, null, 2)}\n`);
    // mkdtemp makes the folder private to the pipeline user; the browser container (another
    // user, read-only mount) must be able to open it to upload the files.
    chmodSync(temp, 0o755);
    rmSync(folder, { recursive: true, force: true });
    renameSync(temp, folder);
    return staging;
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}

/** What was last staged for a job, or undefined when nothing was. */
export function readStaging(config: Pick<StagingConfig, "stagingDir">, jobId: string): Staging | undefined {
  const file = join(resolve(config.stagingDir), jobId, MANIFEST);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Staging) : undefined;
}

/**
 * The absolute path of `file` under `root`, refused when it is absolute, leaves `root`
 * through "..", or is a link (or lies under one) that resolves outside it. A file that
 * does not exist is null when `missingOk`, else an error.
 */
function inside(id: string, file: string, root: string, label: string, hint: string, missingOk = false): string | null {
  const base = resolve(root);
  const path = resolve(base, file);
  const outside = (): DocumentsError =>
    new DocumentsError(`Document ${id}: ${file} is outside ${label}; only the job's built documents and curated copies in the documents folder are staged.`);
  if (isAbsolute(file) || !within(base, path)) throw outside();
  if (!existsSync(path)) {
    if (missingOk) return null;
    throw new DocumentsError(`Document ${id}: ${file} is not found in ${label}${hint}.`);
  }
  if (!within(realpathSync(base), realpathSync(path))) throw outside();
  if (!statSync(path).isFile()) throw new DocumentsError(`Document ${id}: ${file} in ${label} is not a file.`);
  return path;
}

function within(base: string, path: string): boolean {
  const rel = relative(base, path);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

/**
 * The PDF in `bytes`. An owner-encrypted PDF (it opens without a password but restricts
 * editing) is decrypted so its pages merge; one that needs a password is refused.
 */
async function loadPdf(id: string, file: string, bytes: Buffer): Promise<PDFDocument> {
  if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") throw new DocumentsError(`Document ${id}: ${file} is not a PDF`);
  let pdf: PDFDocument;
  try {
    pdf = await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: true });
  } catch (error) {
    throw new DocumentsError(`Document ${id}: ${file} cannot be read as a PDF: ${errorMessage(error)}`);
  }
  if (!pdf.isEncrypted) return pdf;
  // pdf-lib reads compressed object streams while it parses, before they could be decrypted.
  const why = bytes.includes("/ObjStm") ? "it keeps objects in compressed object streams" : decryptPdf(pdf);
  if (why) throw new DocumentsError(`Document ${id}: ${file} is encrypted and cannot be merged (${why}); put an unencrypted copy in the documents folder`);
  return pdf;
}
