// The build and ats-check commands.
//
// build renders cv.html/pdf, and cover-letter.html/pdf when the application has a
// letter. A single-column CV tries normal, compact and tight spacing and keeps the first
// that fits on one page; when none does, it keeps the normal layout on two pages.
//
// ats-check reads cv.pdf back with pdftotext (plain reading order, as a portal parser
// would) and fails when a section heading is missing or out of order, when a bullet does
// not come out as one unbroken run of text, when the CV has more than two pages, or when
// the letter is not exactly one page. It needs poppler (pdftotext, pdfinfo).
//
// Ported from the owner's Resumes repository (cv/build.mjs and cv/ats-check.mjs, MIT;
// see README).

import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import type { CvData } from "./data.ts";
import { DENSITIES, isSingleColumn, labels, pageCount, PdfPrinter, renderDocument, type DocType } from "./render.ts";
import { resolveCv, resolveLetter } from "./resolve.ts";
import type { Lang } from "./types.ts";

type View = { meta: { lang: Lang; layout?: string | undefined } };

async function emit(printer: PdfPrinter, type: DocType, view: View, htmlPath: string, pdfPath: string, out: string[]): Promise<void> {
  const single = isSingleColumn(type, view);
  for (const density of single ? DENSITIES : (["normal"] as const)) {
    writeFileSync(htmlPath, renderDocument(type, view, density));
    await printer.print(htmlPath, pdfPath);
    if (!single || pageCount(pdfPath) === 1) {
      if (single) out.push(`  ${basename(pdfPath)}: 1 page (${density})`);
      return;
    }
  }
  writeFileSync(htmlPath, renderDocument(type, view, "normal"));
  await printer.print(htmlPath, pdfPath);
  out.push(`  ${basename(pdfPath)}: ${pageCount(pdfPath)} pages (does not fit on one)`);
}

/** The build command: writes the HTML and PDF files and returns what it prints. */
export async function buildCommand(data: CvData, appDir: string, app: string): Promise<string> {
  if (!existsSync(join(appDir, "cv.content.yml"))) throw new Error(`${app}: no cv.content.yml`);
  const warnings: string[] = [];
  const out: string[] = [];
  const cv = resolveCv(data, appDir, warnings);
  const letter = resolveLetter(data, appDir, warnings);
  const printer = new PdfPrinter();
  try {
    await emit(printer, "cv", cv, join(appDir, "cv.html"), join(appDir, "cv.pdf"), out);
    if (letter) await emit(printer, "cover-letter", letter, join(appDir, "cover-letter.html"), join(appDir, "cover-letter.pdf"), out);
  } finally {
    await printer.close();
  }
  return [...out, `✓ ${app}`, ...warnings.map((w) => `⚠ ${w}`)].join("\n");
}

const norm = (t: string): string => t.replace(/­/g, "").replace(/\s+/g, " ").trim().toLowerCase();

function pdfPages(pdf: string): number {
  return Number((execFileSync("pdfinfo", [pdf], { encoding: "utf8" }).match(/Pages:\s+(\d+)/) ?? [])[1]);
}

export function atsCheck(data: CvData, appDir: string): { errors: string[]; pages: number; bullets: number } {
  const errors: string[] = [];
  const pdf = join(appDir, "cv.pdf");
  if (!existsSync(pdf)) return { errors: ["cv.pdf not found — build first"], pages: 0, bullets: 0 };
  let raw: string;
  try {
    raw = execFileSync("pdftotext", [pdf, "-"], { encoding: "utf8" });
  } catch {
    return { errors: ["pdftotext not available — install poppler (brew install poppler, apt install poppler-utils)"], pages: 0, bullets: 0 };
  }
  const text = norm(raw);
  const view = resolveCv(data, appDir, []);
  const L = labels(view.meta.lang);
  const expected = [L["SUMMARY"], L["EXPERIENCE"], view.thesis?.bullets.length ? L["THESIS"] : null, view.projects.length ? view.projects_heading || L["PROJECTS"] : null, L["EDUCATION"]]
    .filter((h): h is string => Boolean(h))
    .map((h) => h.toLowerCase());
  // Letter-spaced headings can extract as "EXPER IENC E", so headings match without whitespace.
  const squashed = text.replace(/\s+/g, "");
  let pos = -1;
  for (const h of expected) {
    const at = squashed.indexOf(h.replace(/\s+/g, ""), pos + 1);
    if (at === -1) errors.push(`section "${h}" missing or out of order in extracted text`);
    else pos = at;
  }
  const bullets = [...view.experience.flatMap((e) => e.bullets), ...view.projects.flatMap((p) => p.bullets), ...(view.thesis?.bullets ?? [])];
  // pdftotext drops a hyphen at a line end when it joins the lines, so a bullet that wraps
  // at a hyphen is compared without hyphens too; another section's text inside a bullet
  // still fails.
  const unhyphened = text.replace(/-/g, "");
  for (const b of bullets) {
    const nb = norm(b.replace(/\*\*/g, ""));
    if (!text.includes(nb) && !unhyphened.includes(nb.replace(/-/g, ""))) errors.push(`bullet not extracted as one piece: "${b.slice(0, 70)}…"`);
  }
  const pages = pdfPages(pdf);
  if (pages > 2) errors.push(`cv.pdf has ${pages} pages — keep it to 1-2`);
  const letter = join(appDir, "cover-letter.pdf");
  if (existsSync(letter)) {
    const lp = pdfPages(letter);
    if (lp !== 1) errors.push(`cover-letter.pdf has ${lp} pages — must be exactly 1`);
  }
  return { errors, pages, bullets: bullets.length };
}

export function atsCheckCommand(data: CvData, appDir: string): { ok: boolean; out: string } {
  const { errors, pages, bullets } = atsCheck(data, appDir);
  if (errors.length) return { ok: false, out: [...errors.map((e) => `✗ ${e}`), "", "ATS check FAILED"].join("\n") };
  return { ok: true, out: `✓ ATS check passed (${pages} page(s), ${bullets} bullets extracted intact, sections in order)` };
}
