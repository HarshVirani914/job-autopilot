// The approved letter as plain text, for portals with a text field instead of an
// upload (spec user story 34). It is read from the cover-letter.html the Resumes build
// rendered for the job (cv/templates/cover-letter.njk), the same text as the PDF, so
// no sentence is assembled here: salutation, body paragraphs (and section headings),
// closing and signature, in that order.

import { existsSync, readFileSync } from "node:fs";

import { DocumentsError } from "./config.ts";

export interface LetterText {
  language: string;
  salutation: string;
  paragraphs: string[];
  closing: string;
  signature: string;
  /** Everything above as one text: blank lines between parts, the signature under the closing. */
  text: string;
}

export function letterText(htmlPath: string): LetterText {
  if (!existsSync(htmlPath)) throw new DocumentsError(`The letter ${htmlPath} is not found; run build for the job.`);
  const html = readFileSync(htmlPath, "utf8");
  const part = (cls: string): string => {
    const m = new RegExp(`<p class="${cls}">([\\s\\S]*?)</p>`).exec(html);
    const text = m ? clean(m[1]!) : "";
    if (!text) throw new DocumentsError(`The letter ${htmlPath} has no ${cls}; run build for the job again.`);
    return text;
  };
  const salutation = part("letter-salutation");
  const body = /<div class="letter-body">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? "";
  const paragraphs = [...body.matchAll(/<(p|h2)\b[^>]*>([\s\S]*?)<\/\1>/g)].map((m) => clean(m[2]!)).filter(Boolean);
  if (paragraphs.length === 0) throw new DocumentsError(`The letter ${htmlPath} has no body; run build for the job again.`);
  const closing = part("letter-closing");
  const signature = part("letter-signature");
  const language = /<html[^>]*\blang="([^"]+)"/.exec(html)?.[1] ?? "en";
  const text = [salutation, ...paragraphs, `${closing}\n${signature}`].join("\n\n");
  return { language, salutation, paragraphs, closing, signature, text };
}

/** Tags stripped, entities decoded, whitespace collapsed. */
function clean(html: string): string {
  return decode(html.replace(/<[^>]*>/g, ""))
    .replace(/\s+/g, " ")
    .trim();
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}
