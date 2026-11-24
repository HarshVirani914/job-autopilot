// Validators for cv.content.yml and cover-letter.content.yml. They throw a
// ValidationError (nothing is built from a bad file); non-fatal issues go into the
// caller's `warnings`.
//
// Ported from the owner's Resumes repository (cv/lib/schema.mjs, MIT; see README).

import type { Profile } from "./types.ts";

export class ValidationError extends Error {
  override name = "ValidationError";
}

type Obj = Record<string, unknown>;

const LANGS = ["en", "de"];
const TEMPLATES = ["ai-ml", "full-stack"];

function fail(file: string, msg: string): never {
  throw new ValidationError(`${file}: ${msg}`);
}

const isPlainObject = (v: unknown): v is Obj => v != null && typeof v === "object" && !Array.isArray(v);

function isTextRef(v: unknown): boolean {
  if (typeof v === "string") return v.trim().length > 0;
  return isPlainObject(v) && (typeof v["lib"] === "string" || (Array.isArray(v["lib"]) && v["lib"].length > 0));
}

const normSkill = (s: unknown): string => String(s).toLowerCase().replace(/[\s._/-]+/g, "");

function skillInventory(profile: Profile): Set<string> {
  const set = new Set<string>();
  for (const group of Object.values(profile.skills ?? {})) if (Array.isArray(group)) for (const item of group) set.add(normSkill(item));
  return set;
}

export function validateCvContent(content: unknown, profile: Profile, file: string, warnings: string[]): Obj {
  if (!isPlainObject(content)) fail(file, "top level must be a mapping");
  const meta = content["meta"];
  if (!isPlainObject(meta)) fail(file, "missing `meta` block");
  if (!meta["company"]) fail(file, "meta.company is required");
  if (!meta["role"]) fail(file, "meta.role is required");
  if (!LANGS.includes(meta["lang"] as string)) fail(file, `meta.lang must be one of ${LANGS.join(", ")} (got ${JSON.stringify(meta["lang"])})`);
  if (!TEMPLATES.includes(meta["template"] as string)) fail(file, `meta.template must be one of ${TEMPLATES.join(", ")} (got ${JSON.stringify(meta["template"])})`);
  const pages = meta["pages"] ?? 1;
  if (pages !== 1 && pages !== 2) fail(file, `meta.pages must be 1 or 2 (got ${JSON.stringify(meta["pages"])})`);
  meta["pages"] = pages;

  // v2 content (meta.schema: 2) references the approved library; v1 (legacy) holds strings.
  const v2 = meta["schema"] === 2;
  if (!isTextRef(content["headline"])) fail(file, "headline is required (string, or { lib: id })");
  if (!isTextRef(content["summary"])) fail(file, "summary is required (string, or { lib: id })");
  if (meta["layout"] != null && !["single", "sidebar"].includes(meta["layout"] as string)) fail(file, `meta.layout must be single or sidebar (got ${JSON.stringify(meta["layout"])})`);

  const sidebar = content["sidebar"] ?? {};
  if (!isPlainObject(sidebar)) fail(file, "sidebar must be a mapping");
  const certIds = new Set((profile.certifications ?? []).map((c) => c.id));
  for (const id of (sidebar["certifications"] as unknown[] | undefined) ?? []) {
    if (!certIds.has(String(id))) fail(file, `sidebar.certifications: unknown certification id "${String(id)}" (not in profile.certifications)`);
  }
  const skillGroups = sidebar["skills"] ?? [];
  if (!Array.isArray(skillGroups)) fail(file, "sidebar.skills must be a list of { group, items }");
  const inventory = skillInventory(profile);
  for (const g of skillGroups as unknown[]) {
    if (!isPlainObject(g) || !g["group"] || !Array.isArray(g["items"])) fail(file, "each sidebar.skills entry must be { group: string, items: [string] }");
    const group = String(g["group"]);
    for (const item of g["items"] as unknown[]) {
      if (typeof item !== "string") fail(file, `sidebar.skills group "${group}": items must be strings`);
      if (!inventory.has(normSkill(item))) {
        if (v2) fail(file, `skill "${item}" (group "${group}") is not in profile.skills — only skills from the fact base may appear`);
        warnings.push(`${file}: skill pill "${item}" (group "${group}") matches nothing in profile.skills`);
      }
    }
  }

  const expRefs = new Set((profile.experience ?? []).map((e) => e.id));
  const experience = content["experience"] ?? [];
  if (!Array.isArray(experience)) fail(file, "experience must be a list");
  for (const e of experience as unknown[]) {
    if (!isPlainObject(e) || !e["ref"]) fail(file, "each experience entry needs a `ref`");
    const ref = String(e["ref"]);
    if (!expRefs.has(ref)) fail(file, `experience: unknown ref "${ref}" (not in profile.experience[].id)`);
    if (e["bullets"] != null && !Array.isArray(e["bullets"])) fail(file, `experience "${ref}": bullets must be a list`);
    for (const b of (e["bullets"] as unknown[] | undefined) ?? []) if (!isTextRef(b)) fail(file, `experience "${ref}": each bullet must be a string or { lib: id }`);
  }

  const projects = content["projects"] ?? [];
  if (!Array.isArray(projects)) fail(file, "projects must be a list");
  if (projects.length > 3) fail(file, `projects: max 3 entries (got ${projects.length})`);
  for (const p of projects as unknown[]) {
    if (!isPlainObject(p) || !(p["name"] || p["story"])) fail(file, "each project needs a `story` (v2) or `name`");
    const name = String(p["story"] ?? p["name"]);
    if (p["bullets"] != null && !Array.isArray(p["bullets"])) fail(file, `project "${name}": bullets must be a list`);
    for (const b of (p["bullets"] as unknown[] | undefined) ?? []) if (!isTextRef(b)) fail(file, `project "${name}": each bullet must be a string or { lib: id }`);
  }

  const research = content["research"] ?? [];
  if (!Array.isArray(research)) fail(file, "research must be a list of { text }");
  for (const r of research as unknown[]) if (!isPlainObject(r) || typeof r["text"] !== "string") fail(file, "each research entry must be { text: string }");

  const t = content["thesis"];
  if (t != null) {
    if (!isPlainObject(t)) fail(file, "thesis must be a mapping of { bullets } (v2) or { title, meta, bullets }");
    if (!v2 && (typeof t["title"] !== "string" || !t["title"].trim())) fail(file, "thesis.title must be a non-empty string");
    if (!Array.isArray(t["bullets"])) fail(file, "thesis.bullets must be a list");
    for (const b of t["bullets"] as unknown[]) if (!isTextRef(b)) fail(file, "each thesis bullet must be a string or { lib: id }");
  }
  return content;
}

export function validateLetterContent(content: unknown, file: string, warnings: string[]): Obj {
  if (!isPlainObject(content)) fail(file, "top level must be a mapping");
  const meta = content["meta"];
  if (!isPlainObject(meta)) fail(file, "missing `meta` block");
  if (!meta["company"]) fail(file, "meta.company is required");
  if (!meta["role"]) fail(file, "meta.role is required");
  if (!LANGS.includes(meta["lang"] as string)) fail(file, `meta.lang must be one of ${LANGS.join(", ")}`);
  meta["signature_block"] = Boolean(meta["signature_block"]);

  if (!isPlainObject(content["recipient"] ?? {})) fail(file, "recipient must be a mapping");
  const body = content["body"] ?? {};
  if (!isPlainObject(body)) fail(file, "body must be a mapping");
  const format = body["format"] ?? "flat";
  if (format !== "sections" && format !== "flat") fail(file, `body.format must be 'sections' or 'flat' (got ${JSON.stringify(format)})`);
  body["format"] = format;
  const blocks = body["blocks"] ?? [];
  if (!Array.isArray(blocks) || blocks.length === 0) fail(file, "body.blocks must be a non-empty list");
  for (const b of blocks as unknown[]) {
    if (!isPlainObject(b) || !(b["lib"] != null || (typeof b["text"] === "string" && b["text"].trim()))) {
      fail(file, "each body.blocks entry needs `lib` (library id or list of ids) or a non-empty `text`");
    }
    if (format === "sections" && !b["heading"]) warnings.push(`${file}: body.format is 'sections' but a block has no heading`);
  }
  content["body"] = body;
  if (content["sidebar_bewerbung"] != null && !Array.isArray(content["sidebar_bewerbung"])) fail(file, "sidebar_bewerbung must be a list of strings");
  return content;
}
