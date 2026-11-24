// The CV commands (src/cv/main.ts fit, select, check-truth, build, ats-check, provisional),
// driven as the pipeline and the user run them, on a copy of examples/user-data.
// Ported in part from the Resumes repository's cv/test suites.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { parse, stringify } from "yaml";

const MAIN = new URL("../src/cv/main.ts", import.meta.url).pathname;
const EXAMPLE = new URL("../examples/user-data", import.meta.url).pathname;
const APP = "applications/ExampleCorp_WerkstudentAI";

function dataDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-cv-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(EXAMPLE, dir, { recursive: true });
  return dir;
}

function cv(dir: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [MAIN, ...args], { env: { ...process.env, AUTOPILOT_DATA: dir }, encoding: "utf8", timeout: 120_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** Rewrites the sample posting's front matter with `changes` (null removes a field). */
function posting(dir: string, changes: Record<string, unknown>, app = APP): void {
  const file = join(dir, app, "job_posting.md");
  if (!existsSync(file)) {
    mkdirSync(join(dir, app), { recursive: true });
    cpSync(join(dir, APP, "job_posting.md"), file);
  }
  const [, fm, body] = readFileSync(file, "utf8").match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/) ?? [];
  const jd = { ...(parse(fm ?? "") as Record<string, unknown>), ...changes };
  for (const [k, v] of Object.entries(changes)) if (v === null) delete jd[k];
  writeFileSync(file, `---\n${stringify(jd, { version: "1.1" })}---\n${body ?? ""}`);
}

const yml = (dir: string, file: string): Record<string, unknown> => parse(readFileSync(join(dir, APP, file), "utf8")) as Record<string, unknown>;
const truth = (dir: string, app = APP): { ok: boolean; errors: string[]; provisional: { id: string; critical: boolean }[] } =>
  JSON.parse(cv(dir, "check-truth", app, "--json").out) as { ok: boolean; errors: string[]; provisional: { id: string; critical: boolean }[] };

function editContent(dir: string, file: string, change: (doc: Record<string, unknown>) => void): void {
  const doc = yml(dir, file);
  change(doc);
  writeFileSync(join(dir, APP, file), stringify(doc));
}

test("fit, select and check-truth pass on the example, and selection is deterministic", (t) => {
  const dir = dataDir(t);
  const fit = cv(dir, "fit", APP);
  assert.equal(fit.code, 0, fit.err);
  assert.match(fit.out, /Proposed verdict: APPLY/);
  assert.match(readFileSync(join(dir, APP, "fit.md"), "utf8"), /\| Location \| compatible \| hybrid in Nürnberg: commutable from Nuremberg\. \|/);

  assert.equal(cv(dir, "select", APP).code, 0);
  const first = ["cv.content.yml", "cover-letter.content.yml", "decisions.md"].map((f) => readFileSync(join(dir, APP, f), "utf8"));
  assert.equal(cv(dir, "select", APP).code, 0);
  assert.deepEqual(["cv.content.yml", "cover-letter.content.yml", "decisions.md"].map((f) => readFileSync(join(dir, APP, f), "utf8")), first);

  const content = yml(dir, "cv.content.yml") as { meta: { angle: string }; experience: { ref: string; bullets: { lib: string }[] }[] };
  assert.equal(content.meta.angle, "ai-engineering");
  assert.deepEqual(content.experience.map((e) => e.ref), ["northwind_dev"], "the experience entry's bullets come from its profile story");
  const t1 = truth(dir);
  assert.deepEqual(t1.errors, []);
  assert.equal(t1.ok, true);
});

test("the letter greets a named contact formally by surname, otherwise the company's team", (t) => {
  const dir = dataDir(t);
  const greeting = (): string => {
    assert.equal(cv(dir, "select", APP).code, 0);
    return (yml(dir, "cover-letter.content.yml")["recipient"] as { salutation_line: string }).salutation_line;
  };
  assert.equal(greeting(), "Dear Ms Beispiel,");
  posting(dir, { cv_lang: "de", contact: { name: "Jan", last_name: "Muster", gender: "m" } });
  assert.equal(greeting(), "Sehr geehrter Herr Muster,");
  posting(dir, { contact: { name: "Victoria" } });
  assert.equal(greeting(), "Sehr geehrtes ExampleCorp-Team,", "a first name alone never gets Frau/Herr");
  posting(dir, { cv_lang: "en", contact: null, company: "Big Example GmbH & Co. KG" });
  assert.equal(greeting(), "Dear Big Example Hiring Team,");
});

test("fit: a move, an excluded role type, a mandatory-only internship and preference wording", (t) => {
  const dir = dataDir(t);
  const rows = (): string => {
    assert.equal(cv(dir, "fit", APP).code, 0);
    return readFileSync(join(dir, APP, "fit.md"), "utf8");
  };
  posting(dir, { city: "Hamburg", work_mode: "on-site" });
  assert.match(rows(), /\| Location \| compatible with plan \| on-site in Hamburg: needs a move/);

  posting(dir, { role_type: "thesis" });
  const thesis = rows();
  assert.match(thesis, /\| Role type \| not compatible \| You already have a thesis topic\. \|/);
  assert.match(thesis, /\*\*skip\*\*/);

  posting(dir, { role_type: "internship", internship_kind: "mandatory" });
  assert.match(rows(), /\| Internship kind \| not compatible \|/);

  posting(dir, { role_type: "werkstudent", internship_kind: null, must_haves: ["Python", "Kubernetes ist ein Plus"] });
  assert.match(rows(), /\| Kubernetes ist ein Plus \| (preference|needs judgement) \|/);
});

test("check-truth: free text, an edit that adds words, an unknown number and a banned phrase fail", (t) => {
  const dir = dataDir(t);
  cv(dir, "select", APP);
  editContent(dir, "cv.content.yml", (doc) => {
    const exp = doc["experience"] as { bullets: unknown[] }[];
    const first = exp[0] as { bullets: unknown[] };
    first.bullets[0] = "Led a team of 9 engineers.";
    first.bullets[1] = { lib: "northwind-tests", text: "Added a large test set that runs on every change in GitHub Actions." };
  });
  const errors = truth(dir).errors.join("\n");
  assert.match(errors, /experience northwind_dev #1: free text/);
  assert.match(errors, /number "9" not found/);
  assert.match(errors, /edited text adds "large"/);

  cv(dir, "select", APP);
  editContent(dir, "cv.content.yml", (doc) => {
    const first = (doc["experience"] as { bullets: unknown[] }[])[0] as { bullets: unknown[] };
    first.bullets[0] = { lib: "northwind-forms", text: "Built a Python and FastAPI tool that reads delivery notes with the OpenAI API." };
  });
  assert.deepEqual(truth(dir).errors, [], "removing words is an allowed edit");

  writeFileSync(
    join(dir, "library", "bullets", "extra.yml"),
    stringify({ bullets: [{ id: "extra-auto", angles: ["ai-engineering"], en: "Made the form fully automated.", approved: true }] }),
  );
  editContent(dir, "cv.content.yml", (doc) => {
    ((doc["experience"] as { bullets: unknown[] }[])[0] as { bullets: unknown[] }).bullets[0] = { lib: "extra-auto" };
  });
  assert.match(truth(dir).errors.join("\n"), /a person still checks the flagged fields — "fully automated"/, "config truth.banned applies");
});

test("check-truth: a slot value that is not the posting's fails; application_details numbers never back a CV", (t) => {
  const dir = dataDir(t);
  cv(dir, "select", APP);
  editContent(dir, "cover-letter.content.yml", (doc) => {
    const blocks = (doc["body"] as { blocks: { slots?: Record<string, string> }[] }).blocks;
    const logistics = blocks.find((b) => b.slots) as { slots: Record<string, string> };
    logistics.slots["city"] = "Berlin";
  });
  assert.match(truth(dir).errors.join("\n"), /slot city is "Berlin", but job_posting.md gives "Nürnberg"/);

  // 90402 is the postal code in application_details: form data, not a fact for a CV.
  cv(dir, "select", APP);
  writeFileSync(join(dir, "library", "bullets", "extra.yml"), stringify({ bullets: [{ id: "extra-zip", angles: [], en: "Worked in 90402.", approved: true }] }));
  editContent(dir, "cv.content.yml", (doc) => {
    ((doc["experience"] as { bullets: unknown[] }[])[0] as { bullets: unknown[] }).bullets[0] = { lib: "extra-zip" };
  });
  assert.match(truth(dir).errors.join("\n"), /number "90402" not found/);
});

test("provisional items: usable only in their own application with sources; approve moves one into the library", (t) => {
  const dir = dataDir(t);
  const item = (id: string, forApp: string, extra: Record<string, unknown> = {}) => ({
    id, kind: "bullet", story: "northwind", for_app: forApp, en: "Built a Python and FastAPI tool.", sources: ["stories/northwind.yml#what_i_did"], critical: true, proposed: "2026-11-20", ...extra,
  });
  writeFileSync(
    join(dir, "library", "provisional.yml"),
    `# kept comment\n${stringify({ items: [item("p-own", "ExampleCorp_WerkstudentAI"), item("p-other", "Other_App"), item("p-nosrc", "ExampleCorp_WerkstudentAI", { sources: [] })] })}`,
  );
  cv(dir, "select", APP);
  const use = (id: string): void =>
    editContent(dir, "cv.content.yml", (doc) => {
      ((doc["experience"] as { bullets: unknown[] }[])[0] as { bullets: unknown[] }).bullets[0] = { lib: id };
    });
  use("p-own");
  const own = truth(dir);
  assert.deepEqual([own.errors, own.provisional], [[], [{ id: "p-own", critical: true }]]);
  use("p-other");
  assert.match(truth(dir).errors.join("\n"), /provisional "p-other" was proposed for Other_App, not ExampleCorp_WerkstudentAI/);
  use("p-nosrc");
  assert.match(truth(dir).errors.join("\n"), /provisional "p-nosrc" has no sources/);

  const approved = cv(dir, "provisional", "approve", "p-own", "--en", "Built a Python tool.");
  assert.equal(approved.code, 0, approved.err);
  assert.match(approved.out, /p-own approved → library\/bullets\/northwind.yml/);
  const bullets = readFileSync(join(dir, "library", "bullets", "northwind.yml"), "utf8");
  assert.match(bullets, /# CV bullets for one story card/, "comments stay");
  const placed = (parse(bullets) as { bullets: { id: string; en: string; approved: boolean; for_app?: string }[] }).bullets.find((b) => b.id === "p-own");
  assert.deepEqual([placed?.en, placed?.approved, placed?.for_app], ["Built a Python tool.", true, undefined]);
  assert.equal(cv(dir, "provisional", "reject", "p-other").code, 0);
  assert.deepEqual((parse(readFileSync(join(dir, "library", "provisional.yml"), "utf8")) as { items: { id: string }[] }).items.map((i) => i.id), ["p-nosrc"]);
  assert.match(cv(dir, "provisional", "approve", "nope").err, /no provisional item "nope"/);
});

test("an experience entry with no bullets in its story fails select with what to set", (t) => {
  const dir = dataDir(t);
  const profile = join(dir, "profile", "personal_profile.yml");
  writeFileSync(profile, readFileSync(profile, "utf8").replace("story: northwind", "story: nowhere"));
  const r = cv(dir, "select", APP);
  assert.equal(r.code, 1);
  assert.match(r.err, /experience "northwind_dev": no approved bullets in library\/bullets\/nowhere.yml/);
});

test("an experience entry may name its story as the card's path", (t) => {
  const dir = dataDir(t);
  const before = cv(dataDir(t), "select", APP);
  assert.equal(before.code, 0, before.err);
  const profile = join(dir, "profile", "personal_profile.yml");
  writeFileSync(profile, readFileSync(profile, "utf8").replace("story: northwind", 'story: "stories/northwind.yml"'));
  const r = cv(dir, "select", APP);
  assert.equal(r.code, 0, r.err);
});

const pdfTools = spawnSync("pdftotext", ["-v"]).error === undefined;

test("build writes a one-page CV and letter that ats-check reads back in order", { skip: pdfTools ? false : "needs poppler (pdftotext)" }, (t) => {
  const dir = dataDir(t);
  cv(dir, "select", APP);
  const built = cv(dir, "build", APP);
  assert.equal(built.code, 0, built.err);
  assert.match(built.out, /cv.pdf: 1 page/);
  for (const f of ["cv.html", "cv.pdf", "cover-letter.html", "cover-letter.pdf"]) assert.ok(existsSync(join(dir, APP, f)), f);
  assert.match(readFileSync(join(dir, APP, "cv.html"), "utf8"), /Alex Muster/);
  const ats = cv(dir, "ats-check", APP);
  assert.equal(ats.code, 0, ats.err);
  assert.match(ats.out, /ATS check passed \(1 page\(s\)/);
});
