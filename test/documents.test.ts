// Issue #16: document staging per job. For a released job, stage_documents copies the
// uploads documents.yml picks for its role type and language into the job's staging
// folder (the only files the browser container ever receives), merges them into one
// Anlagen PDF in the configured order, and returns the approved letter text for portals
// with a text field. Only the built CV and letter of the job's own application folder
// and curated copies from the documents folder are ever staged.

import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { createCipheriv, createHash, randomBytes } from "node:crypto";

import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFString, type PDFObject, type PDFRef } from "pdf-lib";

import { DiscoveryKit } from "./discovery-kit.ts";
import type { ToolResult } from "./harness.ts";

const RESUMES = new URL("./fixtures/resumes/", import.meta.url).pathname;
const DOCUMENTS = new URL("./fixtures/documents/", import.meta.url).pathname;
const DOCUMENTS_CONFIG = new URL("./fixtures/documents.yml", import.meta.url).pathname;
const NODE_MODULES = new URL("../node_modules", import.meta.url).pathname;

const kit = new DiscoveryKit();
before(() => kit.before());
after(() => kit.after());
afterEach(() => kit.afterEach());

interface StagedDocument {
  id: string;
  name: string;
  path: string;
  from: "application" | "documents";
  source: string;
  language: string | null;
  pages: number;
  bytes: number;
}

interface Staging {
  jobId: string;
  folder: string;
  language: string;
  roleType: string;
  documents: StagedDocument[];
  skipped: { id: string; reason: string }[];
  warnings: string[];
  anlagen: { name: string; path: string; pages: number; order: string[] };
  letter: {
    language: string;
    salutation: string;
    paragraphs: string[];
    closing: string;
    signature: string;
    text: string;
  } | null;
}

interface Setup {
  resumes: string;
  documents: string;
  staging: string;
  config: string;
}

function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Copies of the Resumes fixture, the documents folder and documents.yml, and an empty staging root. */
function setup(t: TestContext): Setup {
  const resumes = tempDir(t, "autopilot-resumes-");
  cpSync(RESUMES, resumes, { recursive: true });
  symlinkSync(NODE_MODULES, join(resumes, "node_modules"));
  const root = tempDir(t, "autopilot-docs-");
  const documents = join(root, "documents");
  cpSync(DOCUMENTS, documents, { recursive: true });
  const config = join(root, "documents.yml");
  cpSync(DOCUMENTS_CONFIG, config);
  const staging = join(root, "staging");
  return { resumes, documents, staging, config };
}

/** Starts a run and brings it to phase tailoring with the top `limit` acme jobs selected. */
async function tailoring(t: TestContext, opts: { limit?: number; dryRun?: boolean } = {}): Promise<Setup> {
  const s = setup(t);
  await kit.startServer({
    AUTOPILOT_RESUMES: s.resumes,
    AUTOPILOT_DOCUMENTS: s.documents,
    AUTOPILOT_DOCUMENTS_CONFIG: s.config,
    AUTOPILOT_STAGING: s.staging,
  });
  await kit.ok("start_run", { dry_run: opts.dryRun ?? false });
  await kit.ok("complete_phase", { phase: "warm-up" });
  await kit.discover("acme");
  await kit.ok("complete_phase", { phase: "discovery" });
  await kit.ok("select_jobs", { limit: opts.limit ?? 1 });
  await kit.ok("complete_phase", { phase: "selection" });
  return s;
}

interface DraftPlan {
  roleType?: "werkstudent" | "internship" | "full-time";
  postingLanguage?: "en" | "de";
  coverLetter?: boolean;
  verdict?: "apply" | "skip";
}

/** Hands out the next job and drafts it through every cv command; returns its id. */
async function draft(agent: string, plan: DraftPlan = {}): Promise<string> {
  const handed = (await kit.ok("next_job", { agent }))["job"] as { id: string } | null;
  assert.ok(handed, "a job was handed out");
  const id = handed.id;
  await kit.ok("record_job_posting", {
    agent,
    job_id: id,
    ...(plan.coverLetter === false ? { cover_letter: false } : {}),
    front_matter: {
      city: "Nuremberg",
      work_mode: "hybrid",
      role_type: plan.roleType ?? "werkstudent",
      hours_per_week: 20,
      start: "asap",
      duration_months: null,
      german_required: "B2",
      english_required: "C1",
      posting_language: plan.postingLanguage ?? "en",
      must_haves: ["Python experience"],
      nice_to_haves: [],
      responsibilities: ["Build ML pipelines"],
      screener: { who: "Tech lead", worries: ["Python on day one?"] },
      contact: null,
    },
  });
  await cvOk(agent, id, "fit");
  await kit.ok("record_fit", { agent, job_id: id, judgements: [], verdict: plan.verdict ?? "apply", reason: "Python covered." });
  for (const command of ["select", "check-truth", "build", "ats-check"]) await cvOk(agent, id, command);
  await kit.ok("finish_draft", { agent, job_id: id, outcome: "drafted" });
  return id;
}

/** Drafts one job and gates it; with an apply verdict it is released. */
async function released(plan: DraftPlan = {}): Promise<string> {
  const id = await draft("agent-1", plan);
  await kit.ok("gate_jobs");
  return id;
}

async function cvOk(agent: string, jobId: string, command: string): Promise<void> {
  const res = await kit.h.call("run_cv", { agent, job_id: jobId, command });
  assert.equal(res.isError, false, res.text);
  assert.equal(res.data["ok"], true, `${command}: ${String(res.data["stderr"])}`);
}

async function stage(jobId: string): Promise<Staging> {
  return (await kit.ok("stage_documents", { job_id: jobId })) as unknown as Staging;
}

function refused(res: ToolResult, pattern: RegExp): void {
  assert.equal(res.isError, true, `expected a refusal, got ${res.text}`);
  assert.match(res.text, pattern);
}

/** The marker the fake PDFs draw on each page, page by page. */
async function pageMarkers(file: string): Promise<string[]> {
  const doc = await PDFDocument.load(readFileSync(file));
  return doc.getPages().map((page) => {
    const contents = page.node.Contents();
    assert.ok(contents instanceof PDFRawStream, "a fake page has one raw content stream");
    const match = /\((.*)\) Tj/.exec(Buffer.from(contents.getContents()).toString("latin1"));
    assert.ok(match, "the page shows its marker");
    return match[1]!;
  });
}

const PAD = Buffer.from("28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a", "hex");

function rc4(key: Uint8Array, data: Uint8Array): Buffer {
  const st = [...Array(256).keys()];
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + st[i]! + key[i % key.length]!) & 255;
    [st[i], st[j]] = [st[j]!, st[i]!];
  }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, k = 0; n < data.length; n++) {
    i = (i + 1) & 255;
    k = (k + st[i]!) & 255;
    [st[i], st[k]] = [st[k]!, st[i]!];
    out[n] = data[n]! ^ st[(st[i]! + st[k]!) & 255]!;
  }
  return out;
}

/**
 * `pdf` encrypted with the Standard security handler, 128-bit RC4 (revision 3) or AES-128
 * (revision 4), with an empty user password, as an owner-restricted certificate is; with
 * `userPassword` its U entry does not match the empty password. No qpdf needed.
 */
async function ownerEncrypted(pdf: Buffer, cipher: "rc4" | "aes128", userPassword = false): Promise<Buffer> {
  const doc = await PDFDocument.load(pdf, { updateMetadata: false });
  const ctx = doc.context;
  const id0 = randomBytes(16);
  const o = randomBytes(32); // the owner entry only feeds the key; no owner password is checked
  const permissions = -3904; // printing only
  const p = Buffer.alloc(4);
  p.writeInt32LE(permissions);
  const md5 = (...parts: Buffer[]): Buffer => parts.reduce((h, b) => h.update(b), createHash("md5")).digest();
  let key = md5(PAD, o, p, id0);
  for (let i = 0; i < 50; i++) key = md5(key);
  let u = rc4(key, md5(PAD, id0));
  for (let i = 1; i <= 19; i++) u = rc4(Buffer.from(key.map((b) => b ^ i)), u);
  u = Buffer.concat([userPassword ? randomBytes(16) : u, Buffer.alloc(16)]);

  const encrypt = (ref: PDFRef, data: Uint8Array): Buffer => {
    const extra = Buffer.from([ref.objectNumber, ref.objectNumber >> 8, ref.objectNumber >> 16, ref.generationNumber, ref.generationNumber >> 8]);
    const k = md5(key, extra, cipher === "aes128" ? Buffer.from("sAlT") : Buffer.alloc(0));
    if (cipher === "rc4") return rc4(k, data);
    const iv = randomBytes(16);
    const c = createCipheriv("aes-128-cbc", k, iv);
    return Buffer.concat([iv, c.update(data), c.final()]);
  };
  const strings = (ref: PDFRef, value: PDFObject): PDFObject => {
    if (value instanceof PDFString || value instanceof PDFHexString) return PDFHexString.of(encrypt(ref, value.asBytes()).toString("hex"));
    if (value instanceof PDFArray) for (let i = 0; i < value.size(); i++) value.set(i, strings(ref, value.get(i)));
    else if (value instanceof PDFDict) for (const [k, v] of value.entries()) value.set(k, strings(ref, v));
    return value;
  };
  for (const [ref, object] of ctx.enumerateIndirectObjects()) {
    if (object instanceof PDFRawStream) {
      strings(ref, object.dict);
      ctx.assign(ref, PDFRawStream.of(object.dict, encrypt(ref, object.contents)));
    } else ctx.assign(ref, strings(ref, object));
  }
  const dict: Record<string, PDFObject> = {
    Filter: PDFName.of("Standard"),
    O: PDFHexString.of(o.toString("hex")),
    U: PDFHexString.of(u.toString("hex")),
    P: PDFNumber.of(permissions),
    Length: PDFNumber.of(128),
  };
  if (cipher === "rc4") Object.assign(dict, { V: PDFNumber.of(2), R: PDFNumber.of(3) });
  else {
    const cf = ctx.obj({ StdCF: ctx.obj({ CFM: PDFName.of("AESV2"), AuthEvent: PDFName.of("DocOpen"), Length: PDFNumber.of(16) }) });
    Object.assign(dict, { V: PDFNumber.of(4), R: PDFNumber.of(4), CF: cf, StmF: PDFName.of("StdCF"), StrF: PDFName.of("StdCF") });
  }
  ctx.trailerInfo.Encrypt = ctx.register(ctx.obj(dict));
  ctx.trailerInfo.ID = ctx.obj([PDFHexString.of(id0.toString("hex")), PDFHexString.of(id0.toString("hex"))]);
  return Buffer.from(await doc.save({ useObjectStreams: false, updateFieldAppearances: false }));
}

function filesIn(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

describe("stage_documents", () => {
  test("stages the CV, letter and curated documents for an English Werkstudent job, never the certificates", async (t) => {
    const s = await tailoring(t);
    const id = await released();

    const staged = await stage(id);
    assert.equal(staged.jobId, id);
    assert.equal(staged.language, "en");
    assert.equal(staged.roleType, "werkstudent");
    // The browser container reads the folder as another user.
    assert.equal(statSync(staged.folder).mode & 0o055, 0o055);
    assert.deepEqual(
      staged.documents.map((d) => [d.id, d.name, d.from, d.source, d.language, d.pages]),
      [
        ["cv", "Harsh_Virani_CV.pdf", "application", "applications/AcmeRobotics_WerkstudentMachineLearning/cv.pdf", null, 1],
        ["cover-letter", "Harsh_Virani_Cover_Letter.pdf", "application", "applications/AcmeRobotics_WerkstudentMachineLearning/cover-letter.pdf", null, 1],
        ["transcript", "Transcript.pdf", "documents", "transcript_en.pdf", "en", 2],
        ["enrollment", "Enrollment_Certificate.pdf", "documents", "enrollment.pdf", null, 1],
        ["deans-list", "Deans_List_Certificate.pdf", "documents", "deans-list.pdf", null, 1],
        ["techstaunch-letter", "TechStaunch_Experience_Letter.pdf", "documents", "techstaunch-letter.pdf", "en", 1],
      ],
    );
    assert.deepEqual(staged.skipped, []);

    // Each staged file is a copy of its source, in the job's own folder.
    assert.equal(staged.folder, join(s.staging, id));
    for (const d of staged.documents) {
      assert.equal(d.path, join(staged.folder, d.name));
      const source = d.from === "application" ? join(s.resumes, d.source) : join(s.documents, d.source);
      assert.deepEqual(readFileSync(d.path), readFileSync(source), d.id);
      assert.equal(d.bytes, readFileSync(source).length);
    }
    assert.deepEqual(filesIn(staged.folder), [
      "Deans_List_Certificate.pdf",
      "Enrollment_Certificate.pdf",
      "Harsh_Virani_Attachments.pdf",
      "Harsh_Virani_CV.pdf",
      "Harsh_Virani_Cover_Letter.pdf",
      "TechStaunch_Experience_Letter.pdf",
      "Transcript.pdf",
      "staging.json",
    ]);
    const everything = filesIn(staged.folder).map((f) => readFileSync(join(staged.folder, f), "latin1")).join("\n");
    assert.doesNotMatch(everything, /oracle|anthropic/, "the certificates already on the CV are never staged");
  });

  test("merges every staged document into one Anlagen PDF in the configured order", async (t) => {
    await tailoring(t);
    const staged = await stage(await released());

    assert.deepEqual(staged.anlagen.order, ["cover-letter", "cv", "techstaunch-letter", "deans-list", "transcript", "enrollment"]);
    assert.equal(staged.anlagen.name, "Harsh_Virani_Attachments.pdf");
    assert.equal(staged.anlagen.path, join(staged.folder, "Harsh_Virani_Attachments.pdf"));
    assert.equal(staged.anlagen.pages, 7);
    assert.deepEqual(await pageMarkers(staged.anlagen.path), [
      "cover-letter",
      "cv",
      "techstaunch-letter",
      "deans-list",
      "transcript-en-1",
      "transcript-en-2",
      "enrollment",
    ]);
  });

  test("returns the approved letter text for portals with a text field", async (t) => {
    await tailoring(t);
    const staged = await stage(await released());

    assert.deepEqual(staged.letter, {
      language: "en",
      salutation: "Dear Sir or Madam,",
      paragraphs: ["Your posting for <ML> engineers & your agent platform caught my eye.", "I can start on 29 November 2026."],
      closing: "Kind regards,",
      signature: "Harsh Virani",
      text:
        "Dear Sir or Madam,\n\nYour posting for <ML> engineers & your agent platform caught my eye.\n\n" +
        "I can start on 29 November 2026.\n\nKind regards,\nHarsh Virani",
    });
    const manifest = JSON.parse(readFileSync(join(staged.folder, "staging.json"), "utf8")) as Staging;
    assert.deepEqual(manifest, staged, "the staging folder records what was staged");
  });

  test("a German full-time posting gets the German variants and no enrollment certificate", async (t) => {
    await tailoring(t);
    const staged = await stage(await released({ roleType: "full-time", postingLanguage: "de" }));

    assert.equal(staged.language, "de");
    assert.deepEqual(
      staged.documents.map((d) => [d.id, d.name, d.source.split("/").pop(), d.language]),
      [
        ["cv", "Harsh_Virani_Lebenslauf.pdf", "cv.pdf", null],
        ["cover-letter", "Harsh_Virani_Anschreiben.pdf", "cover-letter.pdf", null],
        ["transcript", "Notenspiegel.pdf", "transcript_de.pdf", "de"],
        ["deans-list", "Deans_List_Certificate.pdf", "deans-list.pdf", null],
        // Only an English copy exists, so it is staged for a German posting too.
        ["techstaunch-letter", "TechStaunch_Experience_Letter.pdf", "techstaunch-letter.pdf", "en"],
      ],
    );
    assert.deepEqual(staged.skipped, [{ id: "enrollment", reason: "only for role types werkstudent, internship (this job: full-time)" }]);
    assert.equal(staged.anlagen.name, "Harsh_Virani_Anlagen.pdf");
    assert.deepEqual(staged.anlagen.order, ["cover-letter", "cv", "techstaunch-letter", "deans-list", "transcript"]);
    assert.deepEqual(await pageMarkers(staged.anlagen.path), [
      "cover-letter",
      "cv",
      "techstaunch-letter",
      "deans-list",
      "transcript-de-1",
      "transcript-de-2",
    ]);
    assert.equal(staged.letter?.language, "de");
    assert.equal(staged.letter?.paragraphs[0], "Ihre Ausschreibung & Ihr KI-Team haben mich überzeugt.");
    assert.equal(staged.letter?.closing, "Mit freundlichen Grüßen");
  });

  test("a job whose form takes no cover letter stages no letter and has no letter text", async (t) => {
    await tailoring(t);
    const staged = await stage(await released({ coverLetter: false }));

    assert.deepEqual(staged.documents.map((d) => d.id), ["cv", "transcript", "enrollment", "deans-list", "techstaunch-letter"]);
    assert.deepEqual(staged.skipped, [{ id: "cover-letter", reason: "the job takes no cover letter" }]);
    assert.equal(staged.letter, null);
    assert.deepEqual(staged.anlagen.order, ["cv", "techstaunch-letter", "deans-list", "transcript", "enrollment"]);
  });

  test("staging again replaces the job's folder, so nothing stale is left", async (t) => {
    await tailoring(t);
    const id = await released();
    const first = await stage(id);
    writeFileSync(join(first.folder, "stale.pdf"), "%PDF-1.7 stale\n");

    const second = await stage(id);
    assert.deepEqual(second, first);
    assert.equal(existsSync(join(first.folder, "stale.pdf")), false);
  });

  test("a dry run stages documents too", async (t) => {
    await tailoring(t, { dryRun: true });
    const staged = await stage(await released());
    assert.equal(staged.documents.length, 6);
  });

  test("refuses a job that is not released", async (t) => {
    const s = await tailoring(t, { limit: 2 });
    const queued = await draft("agent-1", { verdict: "skip" });
    await kit.ok("gate_jobs");
    const drafting = ((await kit.ok("next_job", { agent: "agent-2" }))["job"] as { id: string }).id;

    refused(await kit.h.call("stage_documents", { job_id: queued }), /is queued.*released/);
    refused(await kit.h.call("stage_documents", { job_id: drafting }), /is drafting.*released/);
    refused(await kit.h.call("stage_documents", { job_id: "job-unknown" }), /job-unknown/);
    assert.deepEqual(filesIn(s.staging), []);
  });

  describe("only curated copies from the documents folder", () => {
    test("refuses a rule whose file lies outside the documents folder", async (t) => {
      const s = await tailoring(t);
      const outside = join(s.documents, "..", "secrets");
      mkdirSync(outside);
      cpSync(join(DOCUMENTS, "deans-list.pdf"), join(outside, "passport.pdf"));
      writeFileSync(s.config, readFileSync(s.config, "utf8").replace("file: deans-list.pdf", "file: ../secrets/passport.pdf"));
      const id = await released();

      refused(await kit.h.call("stage_documents", { job_id: id }), /deans-list.*\.\.\/secrets\/passport\.pdf.*outside the documents folder/);
      assert.deepEqual(filesIn(s.staging), [], "nothing is staged");
    });

    test("refuses an absolute path", async (t) => {
      const s = await tailoring(t);
      writeFileSync(s.config, readFileSync(s.config, "utf8").replace("file: deans-list.pdf", `file: ${join(DOCUMENTS, "deans-list.pdf")}`));
      const id = await released();

      refused(await kit.h.call("stage_documents", { job_id: id }), /deans-list.*outside the documents folder/);
      assert.deepEqual(filesIn(s.staging), []);
    });

    test("refuses a link in the documents folder that points outside it", async (t) => {
      const s = await tailoring(t);
      const outside = tempDir(t, "autopilot-outside-");
      cpSync(join(DOCUMENTS, "deans-list.pdf"), join(outside, "residence-permit.pdf"));
      rmSync(join(s.documents, "deans-list.pdf"));
      symlinkSync(join(outside, "residence-permit.pdf"), join(s.documents, "deans-list.pdf"));
      const id = await released();

      refused(await kit.h.call("stage_documents", { job_id: id }), /deans-list\.pdf.*outside the documents folder/);
      assert.deepEqual(filesIn(s.staging), []);
    });

    for (const cipher of ["rc4", "aes128"] as const) {
      test(`stages and merges an owner-encrypted (${cipher}) PDF, which opens without a password (#83)`, async (t) => {
        const s = await tailoring(t);
        const original = readFileSync(join(s.documents, "enrollment.pdf"));
        const encrypted = await ownerEncrypted(original, cipher);
        writeFileSync(join(s.documents, "enrollment.pdf"), encrypted);
        await assert.rejects(PDFDocument.load(encrypted), /encrypted/, "the fixture is encrypted");
        const staged = await stage(await released());

        assert.deepEqual(staged.warnings, []);
        assert.ok(staged.anlagen.order.includes("enrollment"));
        const markers = await pageMarkers(staged.anlagen.path);
        assert.equal(markers.at(-1), "enrollment", "the merged page is decrypted");
        const copy = staged.documents.find((d) => d.id === "enrollment");
        assert.ok(copy);
        assert.deepEqual(readFileSync(copy.path), encrypted, "the plain copy is the file as it is");
      });
    }

    test("leaves out an encrypted curated PDF that needs a password, with a warning (#78)", async (t) => {
      const s = await tailoring(t);
      const original = readFileSync(join(s.documents, "enrollment.pdf"));
      writeFileSync(join(s.documents, "enrollment.pdf"), await ownerEncrypted(original, "rc4", true));
      const staged = await stage(await released());
      assert.deepEqual(staged.skipped, [{ id: "enrollment", reason: "enrollment.pdf cannot be read as a PDF" }]);
      assert.deepEqual(staged.warnings, [
        "Document enrollment: enrollment.pdf is encrypted and cannot be merged (it needs a password to open); put an unencrypted copy in the documents folder; left out of the upload.",
      ]);
      assert.ok(!staged.anlagen.order.includes("enrollment"));
    });

    test("leaves out a missing curated document with a warning, refuses a CV that is missing, and refuses a file that is not a PDF", async (t) => {
      const s = await tailoring(t);
      const id = await released();
      rmSync(join(s.documents, "enrollment.pdf"));
      const staged = await stage(id);
      assert.deepEqual(staged.documents.map((d) => d.id), ["cv", "cover-letter", "transcript", "deans-list", "techstaunch-letter"]);
      assert.deepEqual(staged.skipped, [{ id: "enrollment", reason: "enrollment.pdf is not in the documents folder" }]);
      assert.deepEqual(staged.warnings, ["Document enrollment: enrollment.pdf is not found in the documents folder; left out of the upload."]);
      assert.ok(!staged.anlagen.order.includes("enrollment"));

      const cv = join(s.resumes, "applications", "AcmeRobotics_WerkstudentMachineLearning", "cv.pdf");
      const cvBytes = readFileSync(cv);
      rmSync(cv);
      refused(await kit.h.call("stage_documents", { job_id: id }), /cv.*cv\.pdf.*not found in the application folder/);
      writeFileSync(cv, cvBytes);

      cpSync(join(DOCUMENTS, "enrollment.pdf"), join(s.documents, "enrollment.pdf"));
      writeFileSync(join(s.documents, "enrollment.pdf"), "a scan, not a PDF");
      const notPdf = await stage(id);
      assert.deepEqual(notPdf.skipped, [{ id: "enrollment", reason: "enrollment.pdf cannot be read as a PDF" }], "#78: a curated file is left out");
      assert.deepEqual(notPdf.warnings, ["Document enrollment: enrollment.pdf is not a PDF; left out of the upload."]);

      writeFileSync(cv, "a scan, not a PDF");
      refused(await kit.h.call("stage_documents", { job_id: id }), /cv.*cv\.pdf.*not a PDF/);
      assert.deepEqual(filesIn(s.staging), [id], "the refusal leaves only the earlier staging");
    });
  });

  describe("documents.yml", () => {
    test("refuses a merged order that leaves a document out, so none is dropped", async (t) => {
      const s = await tailoring(t);
      writeFileSync(s.config, readFileSync(s.config, "utf8").replace(", enrollment]", "]"));
      const id = await released();

      refused(await kit.h.call("stage_documents", { job_id: id }), /documents\.yml.*order.*enrollment/);
    });

    test("refuses an upload name with a path in it", async (t) => {
      const s = await tailoring(t);
      writeFileSync(s.config, readFileSync(s.config, "utf8").replace("name: Deans_List_Certificate.pdf", "name: ../Deans.pdf"));
      const id = await released();

      refused(await kit.h.call("stage_documents", { job_id: id }), /documents\.yml.*deans-list.*name/);
    });

    test("the repository's documents.yml stages every document in its order", async (t) => {
      const s = await tailoring(t);
      cpSync(new URL("../documents.yml", import.meta.url).pathname, s.config);
      rmSync(s.documents, { recursive: true });
      mkdirSync(s.documents);
      for (const [file, from] of [
        ["transcript.pdf", "transcript_en.pdf"],
        ["enrollment-certificate.pdf", "enrollment.pdf"],
        ["deans-list-certificate.pdf", "deans-list.pdf"],
        ["techstaunch-experience-letter.pdf", "techstaunch-letter.pdf"],
        ["oracle-certificate.pdf", "oracle-certificate.pdf"],
        ["anthropic-certificate.pdf", "anthropic-certificate.pdf"],
      ] as const) {
        cpSync(join(DOCUMENTS, from), join(s.documents, file));
      }
      const staged = await stage(await released());

      assert.deepEqual(staged.anlagen.order, ["cover-letter", "cv", "techstaunch-letter", "transcript", "enrollment", "deans-list"]);
      assert.equal(staged.documents.length, 6);
      assert.doesNotMatch(filesIn(staged.folder).join(" "), /oracle|anthropic/i);
    });
  });
});
