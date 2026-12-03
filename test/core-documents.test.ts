// The documents the user uploads and assigns to upload rules in the core: imported once,
// checked on the way in, kept as versions, named by preflight when missing, and what a job is
// staged from. The test gives commands and reads what they show and the files they leave.

import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { PDFDocument } from "pdf-lib";

import { startCore, type Surface } from "./core-kit.ts";
import { FRONT_MATTER, tailoringCore } from "./core-tasks-kit.ts";

const LIBRARY = new URL("./fixtures/resumes/library", import.meta.url).pathname;

async function done(surface: Surface, command: string, input: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const answer = await surface.give(command, input);
  assert.equal(answer.refused, null, `${command}: ${answer.refused}`);
  return answer.data;
}

const refused = async (surface: Surface, command: string, input: Record<string, unknown> = {}): Promise<string> => (await surface.give(command, input)).refused ?? "";

async function pdf(pages = 1): Promise<Buffer> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  for (let i = 0; i < pages; i++) doc.addPage();
  return Buffer.from(await doc.save());
}

const realDocuments = (bytes: Buffer) => (data: string): void => {
  for (const file of ["transcript.pdf", "enrollment-certificate.pdf"]) writeFileSync(join(data, "documents", file), bytes);
};

const fileNames = (list: Record<string, any>): string[] => list["files"].map((f: any) => `${f.file} v${f.version}`);

test("the documents config and its files are imported once, and no file is changed", async (t) => {
  const bytes = await pdf();
  const { http, mcp, data } = await startCore(t, { seed: realDocuments(bytes) });
  assert.deepEqual((await done(mcp, "list_documents"))["imported"], false);
  const config = readFileSync(join(data, "documents.yml"), "utf8");

  const imported = await done(http, "import_documents");
  assert.deepEqual(imported["added"].sort(), ["enrollment-certificate.pdf", "transcript.pdf"]);
  assert.deepEqual(imported["skipped"], []);
  const list = await done(mcp, "list_documents");
  assert.deepEqual(list["rules"].map((r: any) => r.id), ["cv", "cover-letter", "transcript", "enrollment"]);
  assert.deepEqual(fileNames(list), ["enrollment-certificate.pdf v1", "transcript.pdf v1"]);
  assert.deepEqual(list["missing"], []);
  assert.equal(readFileSync(join(data, "documents.yml"), "utf8"), config);
  assert.equal(await refused(http, "import_documents"), "The documents config was imported already. Change documents and rules here.");
});

test("only a PDF within the size limit is taken, and a replaced one keeps its earlier version", async (t) => {
  const first = await pdf(1);
  const second = await pdf(2);
  const { http, cli } = await startCore(t, { seed: realDocuments(first) });
  await done(http, "import_documents");
  const upload = (file: string, content: Buffer) => ({ file, content: content.toString("base64") });
  assert.equal(await refused(http, "upload_document", upload("notes.pdf", Buffer.from("plain text"))), "notes.pdf is not a PDF.");
  assert.equal(await refused(http, "upload_document", upload("notes.txt", second)), "Give the document a plain file name ending in .pdf, not notes.txt.");
  assert.equal(await refused(http, "upload_document", upload("../out.pdf", second)), "Give the document a plain file name ending in .pdf, not ../out.pdf.");
  assert.equal(await refused(http, "upload_document", upload("big.pdf", Buffer.concat([second, Buffer.alloc(10 * 1024 * 1024)]))), "big.pdf is larger than 10 MB.");
  assert.equal(await refused(http, "upload_document", upload("transcript.pdf", first)), "transcript.pdf already holds exactly this.");

  assert.deepEqual(await done(http, "upload_document", upload("transcript.pdf", second)), { file: "transcript.pdf", version: 2, pages: 2, bytes: second.length });
  assert.equal((await done(http, "get_document", { file: "transcript.pdf", version: 1 }))["content"], first.toString("base64"));
  assert.equal((await done(http, "restore_document", { file: "transcript.pdf", version: 1 }))["version"], 3);
  const kept = (await done(http, "list_documents"))["files"].find((f: any) => f.file === "transcript.pdf");
  assert.deepEqual([kept.version, kept.pages, kept.versions.map((v: any) => v.version)], [3, 1, [3, 2, 1]]);

  const folder = mkdtempSync(join(tmpdir(), "otium-upload-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFileSync(join(folder, "reference.pdf"), second);
  assert.equal((await done(cli, "upload_document", { path: join(folder, "reference.pdf") }))["file"], "reference.pdf");
});

test("preflight names a rule without its document before a run starts", async (t) => {
  const bytes = await pdf();
  const { http, mcp } = await startCore(t, { seed: realDocuments(bytes) });
  await done(http, "import_documents");
  await done(http, "set_document_rule", { id: "language", file: "language.pdf", name: "Language.pdf" });
  assert.deepEqual((await done(mcp, "list_documents"))["missing"], [{ rule: "language", file: "language.pdf" }]);
  const said = await refused(http, "start_run");
  assert.match(said, /curated documents: .*language: language\.pdf/);

  await done(http, "upload_document", { file: "language.pdf", content: bytes.toString("base64") });
  const check = (await done(mcp, "preflight"))["preflight"].checks.find((c: any) => c.name === "curated documents");
  assert.equal(check.ok, true, check.detail);
  assert.equal(await refused(http, "set_document_rule", { id: "bad", file: "a.pdf", name: "no/slash.pdf" }), 'The rules would not be valid: document bad: name "no/slash.pdf" must be a plain .pdf file name');
  assert.equal(await refused(http, "remove_document_rule", { id: "nobody" }), "No rule is called nobody.");
  await done(http, "remove_document_rule", { id: "language" });
  assert.deepEqual((await done(mcp, "list_documents"))["rules"].map((r: any) => r.id), ["cv", "cover-letter", "transcript", "enrollment"]);
});

test("export writes the rules and documents back, keeping a copy of any file it replaces", async (t) => {
  const first = await pdf(1);
  const second = await pdf(2);
  const { http, data } = await startCore(t, { seed: realDocuments(first) });
  await done(http, "import_documents");
  await done(http, "upload_document", { file: "transcript.pdf", content: second.toString("base64") });
  const out = await done(http, "export_documents");
  assert.ok(out["written"].includes("documents/transcript.pdf"), String(out["written"]));
  assert.deepEqual(readFileSync(join(data, "documents", "transcript.pdf")), second);
  const copy = out["backups"].find((b: string) => b.includes("transcript.pdf"));
  assert.deepEqual(readFileSync(copy), first);
});

test("a job is staged from the store, whatever the files say now", async (t) => {
  const bytes = await pdf(3);
  const kit = await tailoringCore(t, { batch: 1, env: { AUTOPILOT_CV_SCRIPT: new URL("./fixtures/fake-cv.mjs", import.meta.url).pathname } });
  cpSync(LIBRARY, join(kit.data, "library"), { recursive: true });
  realDocuments(bytes)(kit.data);
  await kit.give("import_documents", {}, "dashboard");
  rmSync(join(kit.data, "documents"), { recursive: true });
  rmSync(join(kit.data, "documents.yml"));

  const task = (await kit.give("next_task"))["task"];
  const on = (command: string, input: Record<string, unknown> = {}) => kit.give(command, { task_id: task.id, ...input });
  await on("record_job_posting", { front_matter: { ...FRONT_MATTER, must_haves: ["Python experience"] } });
  await on("run_cv", { command: "fit" });
  await on("record_fit", { judgements: [], verdict: "apply", reason: "fits" });
  await on("build_application");
  await on("report_task", { outcome: "done" });
  const record = await kit.settle(task.jobId, "needs_you");
  const staged = record["stages"].find((s: any) => s.stage === "staged");
  assert.deepEqual(staged["produced"].warnings, []);
  assert.deepEqual(readFileSync(join(staged["produced"].folder, "Alex_Muster_Transcript.pdf")).length, bytes.length);
});
