// The user's documents in the core: the upload rules and the PDFs they name, imported once from
// the user data directory, changed only by the user, kept as versions and exported back. Owns
// their tables and the copy of the newest versions that preflight and staging read; the files
// the user keeps are written only by an export.

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse, stringify } from "yaml";
import { z } from "zod";

import { dataPaths, type DataPaths } from "../config/data-dir.ts";
import { DocumentsError, parseDocuments, type DocumentsConfig, type PerLanguage } from "../documents/config.ts";
import { readablePdf } from "../documents/stage-files.ts";
import { errorMessage } from "../util/error.ts";
import { appendEvent } from "./events.ts";
import { Refusal } from "./refusal.ts";
import type { Change } from "./runs.ts";

/** An uploaded document may be this large; portals refuse far smaller ones. */
const MOST_MB = 10;
const MOST_BYTES = MOST_MB * 1024 * 1024;
/** Where the newest versions are laid out for what reads files; inside the user data directory. */
const VIEW = ".approved-documents";

type Env = Record<string, string | undefined>;

export const perLanguageShape = z.union([z.string(), z.strictObject({ en: z.string().optional(), de: z.string().optional() })]);

export const ruleShape = z.strictObject({
  id: z.string(),
  /** documents: an uploaded document. application: built for each job. */
  from: z.enum(["documents", "application"]),
  file: perLanguageShape,
  name: perLanguageShape,
  roleTypes: z.array(z.string()).nullable(),
  coverLetter: z.boolean(),
});

const versionShape = z.strictObject({ version: z.number().int(), at: z.string(), who: z.string(), bytes: z.number().int(), pages: z.number().int() });

export const documentListShape = z.strictObject({
  imported: z.boolean(),
  rules: z.array(ruleShape),
  attachments: z.strictObject({ name: perLanguageShape, order: z.array(z.string()) }).nullable(),
  files: z.array(versionShape.extend({ file: z.string(), versions: z.array(versionShape) })),
  /** Rules naming a document that has not been uploaded. */
  missing: z.array(z.strictObject({ rule: z.string(), file: z.string() })),
});

/** The documents.yml document, as kept. */
type Config = {
  documents: { id: string; from?: "documents" | "application"; file: PerLanguage; name: PerLanguage; when?: { role_types?: string[]; cover_letter?: true } }[];
  anlagen: { name: PerLanguage; order?: string[] };
};

type FileRow = { file: string; version: number; sha: string; bytes: number; pages: number; who: string; at: string };

const files = (dataDir: string, env: Env): DataPaths => dataPaths({ ...env, AUTOPILOT_DATA: resolve(dataDir), AUTOPILOT_RESUMES: "" });

const shaOf = (content: Uint8Array): string => createHash("sha256").update(content).digest("hex");

function keptConfig(db: DatabaseSync): Config | null {
  const row = db.prepare("SELECT config FROM core_document_rules ORDER BY version DESC LIMIT 1").get() as { config: string } | undefined;
  return row ? (JSON.parse(row.config) as Config) : null;
}

/** Every version of every uploaded document, without its bytes, the newest of each name first. */
const fileRows = (db: DatabaseSync): FileRow[] =>
  (db.prepare("SELECT file, version, sha, bytes, pages, who, at FROM core_documents ORDER BY file, version DESC").all() as FileRow[]).map((r) => ({ ...r }));

const newest = (db: DatabaseSync): FileRow[] => fileRows(db).filter((r, i, all) => all[i - 1]?.file !== r.file);

const contentOf = (db: DatabaseSync, file: string, version: number): Buffer =>
  Buffer.from((db.prepare("SELECT content FROM core_documents WHERE file = ? AND version = ?").get(file, version) as { content: Uint8Array }).content);

/** The files a rule takes from the uploaded documents, one per language variant. */
const namedBy = (rule: { from: "documents" | "application"; file: PerLanguage }): string[] =>
  rule.from === "application" ? [] : typeof rule.file === "string" ? [rule.file] : Object.values(rule.file).filter((f): f is string => typeof f === "string");

function parsed(config: Config): DocumentsConfig {
  try {
    return parseDocuments(config, (problem) => new DocumentsError(problem));
  } catch (error) {
    throw new Refusal(`The rules would not be valid: ${errorMessage(error)}`);
  }
}

function checkName(file: string): void {
  const parts = file.split("/");
  if (!/\.pdf$/i.test(file) || file.includes("\\") || parts.some((p) => p === "" || p.startsWith("."))) throw new Refusal(`Give the document a plain file name ending in .pdf, not ${file}.`);
}

/** An uploaded document's name and bytes, refused when either cannot be taken; reading the PDF itself is left to `pagesOf`. */
export function incoming(input: { file?: string | undefined; content?: string | undefined; path?: string | undefined }): { file: string; content: Buffer } {
  if ((input.content === undefined) === (input.path === undefined)) throw new Refusal("Give either the content of a document or the path of a file on this computer.");
  let content: Buffer;
  if (input.path === undefined) content = Buffer.from(input.content as string, "base64");
  else {
    if (!isAbsolute(input.path)) throw new Refusal(`Give the path as an absolute path, not ${input.path}.`);
    const there = statSync(input.path, { throwIfNoEntry: false });
    if (!there?.isFile()) throw new Refusal(`There is no file at ${input.path}.`);
    if (there.size > MOST_BYTES) throw new Refusal(`${input.path} is larger than ${MOST_MB} MB.`);
    content = readFileSync(input.path);
  }
  const file = input.file ?? (input.path === undefined ? undefined : basename(input.path));
  if (file === undefined) throw new Refusal("Give the document a file name.");
  checkName(file);
  if (content.length > MOST_BYTES) throw new Refusal(`${file} is larger than ${MOST_MB} MB.`);
  if (content.subarray(0, 5).toString("latin1") !== "%PDF-") throw new Refusal(`${file} is not a PDF.`);
  return { file, content };
}

/** How many pages a document has; refused when staging could not merge it. */
export async function pagesOf(file: string, content: Buffer): Promise<number> {
  try {
    return (await readablePdf(file, file, content)).getPageCount();
  } catch (error) {
    if (!(error instanceof DocumentsError)) throw error;
    throw new Refusal(`${file} cannot be used: ${error.message}`);
  }
}

/** Keeps a document as its next version; refused when the newest version holds the same bytes. */
export function addDocument(c: Change, file: string, content: Buffer, pages: number, note: string): { file: string; version: number; pages: number; bytes: number } {
  const now = newest(c.db).find((r) => r.file === file);
  const sha = shaOf(content);
  if (now?.sha === sha) throw new Refusal(`${file} already holds exactly this.`);
  const version = (now?.version ?? 0) + 1;
  c.db.prepare("INSERT INTO core_documents (file, version, sha, bytes, pages, content, who, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(file, version, sha, content.length, pages, content, c.who, c.at);
  appendEvent(c.db, { subject: { kind: "document", id: file }, kind: "document_kept", who: c.who, reason: note || c.reason, change: { from: now ? `version ${now.version}` : null, to: `version ${version}` }, at: c.at });
  return { file, version, pages, bytes: content.length };
}

function keepConfig(c: Change, config: Config, what: string): void {
  const version = Number((c.db.prepare("SELECT COALESCE(MAX(version), 0) AS n FROM core_document_rules").get() as { n: number }).n) + 1;
  c.db.prepare("INSERT INTO core_document_rules (version, config, who, note, at) VALUES (?, ?, ?, ?, ?)").run(version, JSON.stringify(config), c.who, what, c.at);
  appendEvent(c.db, { subject: { kind: "document", id: "rules" }, kind: "rules_changed", who: c.who, reason: c.reason, change: { from: version === 1 ? null : `version ${version - 1}`, to: what }, at: c.at });
}

export type Imported = { config: Config; found: { file: string; content: Buffer; pages: number }[]; skipped: { file: string; why: string }[] };

/** Reads documents.yml and the documents it names, without keeping anything; refused when the config cannot be read. */
export async function readForImport(dataDir: string, env: Env): Promise<Imported> {
  const paths = files(dataDir, env);
  let config: Config;
  let rules: DocumentsConfig;
  try {
    config = parse(readFileSync(paths.documentsConfigPath, "utf8")) as Config;
    rules = parseDocuments(config, (problem) => new DocumentsError(problem));
  } catch (error) {
    throw new Refusal(`The documents config ${paths.documentsConfigPath} cannot be imported: ${errorMessage(error)}`);
  }
  const found: Imported["found"] = [];
  const skipped: Imported["skipped"] = [];
  for (const file of new Set(rules.documents.flatMap(namedBy))) {
    const path = join(paths.documentsDir, file);
    try {
      if (relative(paths.documentsDir, path).startsWith("..")) throw new Refusal(`${file} is outside the documents folder.`);
      if (!existsSync(path)) throw new Refusal(`${file} is not in the documents folder.`);
      const { content } = incoming({ file, path: resolve(path) });
      found.push({ file, content, pages: await pagesOf(file, content) });
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      skipped.push({ file, why: error.message });
    }
  }
  return { config, found, skipped };
}

const ONCE = "The documents config was imported already. Change documents and rules here.";

export function checkNotImported(db: DatabaseSync): void {
  if (keptConfig(db)) throw new Refusal(ONCE);
}

/** Keeps what `readForImport` found; refused when something was imported meanwhile. */
export function importDocuments(c: Change, read: Imported): { added: string[]; skipped: Imported["skipped"] } {
  checkNotImported(c.db);
  keepConfig(c, read.config, "imported documents.yml");
  const kept = new Map(newest(c.db).map((r) => [r.file, r.sha]));
  const added: string[] = [];
  for (const { file, content, pages } of read.found) {
    if (kept.get(file) === shaOf(content)) continue;
    addDocument(c, file, content, pages, "imported from the documents folder");
    added.push(file);
  }
  return { added, skipped: read.skipped };
}

export function listDocuments(db: DatabaseSync): z.infer<typeof documentListShape> {
  const config = keptConfig(db);
  const rules = config ? parsed(config) : null;
  const rows = fileRows(db);
  const list = newest(db).map(({ sha: _sha, ...r }) => ({ ...r, versions: rows.filter((v) => v.file === r.file).map(({ version, at, who, bytes, pages }) => ({ version, at, who, bytes, pages })) }));
  const has = new Set(list.map((f) => f.file));
  return {
    imported: config !== null,
    rules: rules?.documents ?? [],
    attachments: rules ? { name: rules.anlagenName, order: rules.order } : null,
    files: list,
    missing: (rules?.documents ?? []).flatMap((r) => namedBy(r).filter((f) => !has.has(f)).map((file) => ({ rule: r.id, file }))),
  };
}

/** One version of a document, by default the newest; refused when there is none. */
export function documentOf(db: DatabaseSync, file: string, version?: number): { file: string; version: number; content: string } {
  const versions = fileRows(db).filter((r) => r.file === file);
  const row = version === undefined ? versions[0] : versions.find((v) => v.version === version);
  if (!row) throw new Refusal(versions.length === 0 ? `No document is kept as ${file}.` : `${file} has no version ${version}.`);
  return { file, version: row.version, content: contentOf(db, file, row.version).toString("base64") };
}

/** Takes an earlier version of a document into use again, as a new version. */
export function restoreDocument(c: Change, file: string, version: number): { file: string; version: number; pages: number; bytes: number } {
  const versions = fileRows(c.db).filter((r) => r.file === file);
  const old = versions.find((v) => v.version === version);
  if (!old) throw new Refusal(versions.length === 0 ? `No document is kept as ${file}.` : `${file} has no version ${version}.`);
  if (versions[0] === old) throw new Refusal(`${file} is at version ${version} already.`);
  return addDocument(c, file, contentOf(c.db, file, version), old.pages, `restored version ${version}`);
}

/**
 * The rules as they stand, for a change. Without an import, a user data directory that has no
 * documents.yml starts empty; one that has is imported first, or its rules would be lost.
 */
function editable(db: DatabaseSync, dataDir: string, env: Env): Config {
  const config = keptConfig(db);
  if (config) return config;
  const path = files(dataDir, env).documentsConfigPath;
  if (existsSync(path)) throw new Refusal(`Import ${path} first, so its rules are kept.`);
  return { documents: [], anlagen: { name: "Attachments.pdf" } };
}

export type RuleInput = { id: string; from?: "documents" | "application" | undefined; file: PerLanguage; name: PerLanguage; role_types?: string[] | undefined; cover_letter?: boolean | undefined };

/** Adds an upload rule, or replaces the one of the same id; refused when the rules would not be valid. */
export function setRule(c: Change, dataDir: string, env: Env, input: RuleInput): void {
  const config = editable(c.db, dataDir, env);
  const from = input.from ?? "documents";
  const rule: Config["documents"][number] = { id: input.id, from, file: input.file, name: input.name, when: { ...(input.role_types?.length ? { role_types: input.role_types } : {}), ...(input.cover_letter ? { cover_letter: true as const } : {}) } };
  for (const file of namedBy({ from, file: input.file })) checkName(file);
  const known = config.documents.some((r) => r.id === input.id);
  const order = config.anlagen.order ?? config.documents.map((r) => r.id);
  const next: Config = {
    documents: known ? config.documents.map((r) => (r.id === input.id ? rule : r)) : [...config.documents, rule],
    anlagen: { ...config.anlagen, order: known ? order : [...order, input.id] },
  };
  parsed(next);
  keepConfig(c, next, `${known ? "changed" : "added"} rule ${input.id}`);
}

export function removeRule(c: Change, dataDir: string, env: Env, id: string): void {
  const config = editable(c.db, dataDir, env);
  if (!config.documents.some((r) => r.id === id)) throw new Refusal(`No rule is called ${id}.`);
  const next: Config = {
    documents: config.documents.filter((r) => r.id !== id),
    anlagen: { ...config.anlagen, ...(config.anlagen.order ? { order: config.anlagen.order.filter((o) => o !== id) } : {}) },
  };
  parsed(next);
  keepConfig(c, next, `removed rule ${id}`);
}

/** Sets the upload name of the merged PDF and the order its documents go in. */
export function setAttachments(c: Change, dataDir: string, env: Env, name: PerLanguage, order: string[]): void {
  const config = editable(c.db, dataDir, env);
  const next: Config = { ...config, anlagen: { name, order } };
  parsed(next);
  keepConfig(c, next, "changed the merged PDF");
}

/** Writes the rules and the newest documents into a folder, by default over the user's own; a file it replaces is kept beside it. */
export function exportDocuments(c: Change, dataDir: string, env: Env, folder: string | undefined): { folder: string; written: string[]; backups: string[] } {
  if (folder !== undefined && !isAbsolute(folder)) throw new Refusal(`Give the folder as an absolute path, not ${folder}.`);
  const config = keptConfig(c.db);
  if (!config) throw new Refusal("Nothing has been imported yet, so there is nothing to export.");
  const paths = files(dataDir, env);
  const documentsDir = folder === undefined ? paths.documentsDir : join(folder, "documents");
  const wanted: { label: string; target: string; content: Buffer }[] = [
    { label: "documents.yml", target: folder === undefined ? paths.documentsConfigPath : join(folder, "documents.yml"), content: Buffer.from(stringify(config)) },
    ...newest(c.db).map((r) => ({ label: `documents/${r.file}`, target: join(documentsDir, r.file), content: contentOf(c.db, r.file, r.version) })),
  ];
  const written: string[] = [];
  const backups: string[] = [];
  for (const { label, target, content } of wanted) {
    const there = existsSync(target) ? readFileSync(target) : null;
    if (there?.equals(content)) continue;
    mkdirSync(dirname(target), { recursive: true });
    if (there) {
      const backup = `${target}.before-export-${c.at.replaceAll(":", "-")}`;
      copyFileSync(target, backup);
      backups.push(backup);
    }
    writeFileSync(target, content);
    written.push(label);
  }
  const into = folder ?? paths.dataDir;
  appendEvent(c.db, { subject: { kind: "document", id: "export" }, kind: "documents_exported", who: c.who, reason: c.reason, change: { from: null, to: `${written.length} files into ${into}` }, at: c.at });
  return { folder: into, written, backups };
}

/** Writes a file only when it differs, renamed into place so that a reader never sees half of it. */
function put(path: string, content: Buffer): void {
  if (existsSync(path) && readFileSync(path).equals(content)) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const next = `${path}.${process.pid}.next`;
  writeFileSync(next, content, { mode: 0o600 });
  renameSync(next, path);
}

/**
 * Where preflight and staging read the rules and documents once they are kept: a copy of the
 * newest versions. Null before that. Read on its own connection, which may be asked inside a
 * transaction.
 */
export function keptDocumentPaths(dataDir: string): Pick<DataPaths, "documentsConfigPath" | "documentsDir"> | null {
  const database = join(dataDir, "otium.db");
  if (!existsSync(database)) return null;
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 10000;");
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'core_document_rules'").get()) return null;
    const config = keptConfig(db);
    if (!config) return null;
    const view = join(dataDir, VIEW);
    const documentsDir = join(view, "documents");
    mkdirSync(documentsDir, { recursive: true, mode: 0o700 });
    const rows = newest(db);
    for (const r of rows) put(join(documentsDir, r.file), contentOf(db, r.file, r.version));
    const own = new Set(rows.map((r) => r.file));
    for (const entry of readdirSync(documentsDir, { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && !own.has(relative(documentsDir, join(entry.parentPath, entry.name)))) rmSync(join(entry.parentPath, entry.name), { force: true });
    }
    const documentsConfigPath = join(view, "documents.yml");
    put(documentsConfigPath, Buffer.from(stringify(config)));
    return { documentsConfigPath, documentsDir };
  } finally {
    db.close();
  }
}
