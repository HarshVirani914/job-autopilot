// Renders a CV or cover letter to HTML (Nunjucks templates and hand-written CSS in
// src/cv/templates and src/cv/styles), and prints HTML to an A4 PDF with Chromium.
//
// Ported from the owner's Resumes repository (cv/lib/render.mjs and cv/lib/pdf.mjs, MIT;
// see README).

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import nunjucks from "nunjucks";
import type { Browser } from "playwright";

import type { Lang } from "./types.ts";
import { loadYaml } from "./yaml.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const TEMPLATE_DIR = join(HERE, "templates");
const STYLE_DIR = join(HERE, "styles");

export type DocType = "cv" | "cover-letter";
type Kind = DocType | "cv-single";

const CSS_FILES: Record<Kind, string[]> = {
  cv: ["tokens.css", "base.css", "cv.css"],
  "cv-single": ["tokens.css", "base.css", "cv.css", "cv-single.css"],
  "cover-letter": ["tokens.css", "base.css", "cover-letter.css"],
};

/** The CSS files as one inline bundle, with font URLs made absolute so the HTML works anywhere. */
function cssBundle(kind: Kind): string {
  return CSS_FILES[kind]
    .map((f) => readFileSync(join(STYLE_DIR, f), "utf8"))
    .join("\n")
    .replace(/url\(\s*(['"]?)fonts\//g, (_m, q: string) => `url(${q}${pathToFileURL(join(STYLE_DIR, "fonts")).href}/`);
}

export type Labels = Record<string, string> & { months: string[]; months_full?: string[]; present: string };

export function labels(lang: Lang): Labels {
  return loadYaml(join(TEMPLATE_DIR, "labels", `${lang}.yml`)) as Labels;
}

function buildEnv(lang: Lang): nunjucks.Environment {
  const env = nunjucks.configure(TEMPLATE_DIR, { autoescape: true, trimBlocks: true, lstripBlocks: true });
  const L = labels(lang);
  // "2025-03" is "Mar 2025" / "März 2025"; anything else passes through.
  const date = (val: unknown): string => {
    if (!val) return "";
    const m = String(val).match(/^(\d{4})-(\d{2})$/);
    if (!m) return String(val);
    return `${L.months[Number(m[2]) - 1] ?? m[2]} ${m[1]}`;
  };
  env.addFilter("date", date);
  // An empty end date is "Present" / "Heute".
  env.addFilter("present", (val: unknown) => (val ? date(val) : L.present));
  // An ISO date is "22.08.2026" (de) / "August 22, 2026" (en).
  env.addFilter("longdate", (val: unknown) => {
    if (!val) return "";
    const m = String(val).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return String(val);
    const [, y, mo, d] = m;
    if (lang === "de") return `${d}.${mo}.${y}`;
    const month = L.months_full?.[Number(mo) - 1] ?? L.months[Number(mo) - 1];
    return `${month} ${Number(d)}, ${y}`;
  });
  // Inline **bold** only; the input is escaped here too.
  env.addFilter("mdBold", (val: unknown) => {
    if (val == null) return "";
    const esc = String(val).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return new nunjucks.runtime.SafeString(esc.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>"));
  });
  return env;
}

// Extra CSS per density, appended to a single-column CV that barely spills onto page 2.
const DENSITY_CSS = {
  normal: "",
  compact: `@page { margin: 11mm 14mm; }
    .single section { margin-bottom: 11px; } .entry, .project { margin-bottom: 10px; }
    .single-header { margin-bottom: 11px; } body { line-height: 1.38; }`,
  tight: `@page { margin: 9mm 12mm; }
    :root { --fs-body: 10px; --fs-heading: 14.5px; --fs-name: 27px; }
    .single section { margin-bottom: 9px; } .entry, .project { margin-bottom: 8px; }
    .single-header { margin-bottom: 9px; } body { line-height: 1.34; }
    .entry li, .project li, .research-list li { margin-bottom: 2px; }`,
};
export type Density = keyof typeof DENSITY_CSS;
export const DENSITIES = Object.keys(DENSITY_CSS) as Density[];

/** A CV defaults to the single-column layout (ATS-safe); `meta.layout: sidebar` keeps two columns. */
export function isSingleColumn(type: DocType, view: { meta: { layout?: string | undefined } }): boolean {
  return type === "cv" && view.meta.layout !== "sidebar";
}

export function renderDocument(type: DocType, view: { meta: { lang: Lang; layout?: string | undefined } }, density: Density = "normal"): string {
  const lang = view.meta.lang;
  const kind: Kind = isSingleColumn(type, view) ? "cv-single" : type;
  const template = { cv: "cv.njk", "cv-single": "cv-single.njk", "cover-letter": "cover-letter.njk" }[kind];
  return buildEnv(lang).render(template, {
    ...view,
    L: labels(lang),
    doctype: type,
    css: cssBundle(kind) + (kind === "cv-single" ? DENSITY_CSS[density] : ""),
  });
}

/** One Chromium for a build; close it when done. */
export class PdfPrinter {
  #browser: Browser | null = null;

  async #open(): Promise<Browser> {
    if (this.#browser) return this.#browser;
    const { chromium } = await import("playwright");
    try {
      this.#browser = await chromium.launch();
    } catch (err) {
      throw new Error(`could not launch Chromium (${(err as Error).message}).\nRun: npx playwright install chromium`);
    }
    return this.#browser;
  }

  /** Prints the HTML file to an A4 PDF; returns its size in bytes. */
  async print(htmlPath: string, pdfPath: string): Promise<number> {
    const page = await (await this.#open()).newPage();
    try {
      await page.goto(pathToFileURL(htmlPath).href, { waitUntil: "networkidle" });
      await page.emulateMedia({ media: "print" });
      await page.pdf({ path: pdfPath, format: "A4", printBackground: true, preferCSSPageSize: true });
    } finally {
      await page.close();
    }
    const size = statSync(pdfPath).size;
    if (size < 1024) throw new Error(`${pdfPath} looks empty (${size} bytes)`);
    return size;
  }

  async close(): Promise<void> {
    await this.#browser?.close();
    this.#browser = null;
  }
}

/** The page count of a PDF, read from its page objects. */
export function pageCount(pdfPath: string): number {
  return (readFileSync(pdfPath).toString("latin1").match(/\/Type\s*\/Page[^s]/g) ?? []).length;
}
