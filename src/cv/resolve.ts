// Turns the profile and an application's content files into the view models the
// Nunjucks templates render.
//
// Ported from the owner's Resumes repository (cv/lib/resolve.mjs, MIT; see README).

import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

import type { CvData } from "./data.ts";
import { validateCvContent, validateLetterContent } from "./schema.ts";
import type { Bilingual, Lang, Profile, TextRef } from "./types.ts";
import { loadYaml } from "./yaml.ts";

type Obj = Record<string, unknown>;

function contactBlock(data: CvData, profile: Profile, lang: Lang) {
  const p = profile.personal;
  const loc = lang === "de" && p.location?.display_de ? p.location.display_de : p.location?.display;
  return {
    name: p.full_name,
    email: p.email,
    phone: p.phone?.display,
    location: loc,
    city: p.location?.city ?? loc ?? "",
    linkedin: p.links?.linkedin?.handle,
    linkedin_url: p.links?.linkedin?.url,
    github: p.links?.github?.handle,
    github_url: p.links?.github?.url,
    portfolio: p.links?.portfolio,
    photo: p.photo?.path ? pathToFileURL(join(data.dataDir, p.photo.path)).href : null,
    photo_alt: p.photo?.alt ?? "",
  };
}

function educationBlock(profile: Profile, lang: Lang) {
  const pick = <T>(de: T | undefined, en: T | undefined): T | undefined => (lang === "de" && de ? de : en);
  return (profile.education ?? []).map((e) => ({
    degree: pick(e.degree_de, e.degree),
    institution: pick(e.institution_de, e.institution),
    short_name: e.short_name,
    location: pick(e.location_de, e.location),
    start_date: e.start_date,
    end_date: e.end_date,
    expected_graduation: e.expected_graduation,
    status: e.status,
    // The grade string comes verbatim from the profile, so the scale label is never lost.
    grade: pick(e.grading?.display_de, e.grading?.display_en) ?? null,
    key_modules: pick(e.key_modules_de, e.key_modules) ?? [],
  }));
}

function awardsBlock(profile: Profile, chosen: unknown, lang: Lang) {
  const list = profile.awards ?? [];
  const picked = Array.isArray(chosen) ? chosen.map((t) => list.find((a) => a.title === t)).filter((a) => a !== undefined) : list;
  return picked.map((a) => ({
    title: a.title,
    org: (lang === "de" && a.organization_de) || a.organization || "",
    year: a.year ?? "",
    desc: a.description ?? "",
    url: a.proof_url ?? a.news_url ?? "",
  }));
}

function languagesBlock(profile: Profile, lang: Lang) {
  const rows = (profile.languages ?? []).map((l) => ({
    language: lang === "de" && l.language_de ? l.language_de : l.language,
    display: lang === "de" && l.display_de ? l.display_de : l.display ?? l.level,
  }));
  // Consecutive languages with the same level share a line ("Hindi, Gujarati — Muttersprache").
  const merged: typeof rows = [];
  for (const row of rows) {
    const prev = merged[merged.length - 1];
    if (prev && prev.display === row.display) prev.language += `, ${row.language}`;
    else merged.push({ ...row });
  }
  return merged;
}

const MONTHS_EN = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MONTHS_DE = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];

/** profile.availability.start_date as a line that never reads as stale. */
function startLine(raw: unknown, lang: Lang): string {
  const immediate = lang === "de" ? "Ab sofort verfügbar" : "Available immediately";
  const fromLabel = lang === "de" ? "Verfügbar ab" : "Available from";
  const months = lang === "de" ? MONTHS_DE : MONTHS_EN;
  if (!raw || /^(immediate|asap|sofort|now)$/i.test(String(raw).trim())) return immediate;
  const now = new Date();
  const current = now.getFullYear() * 12 + now.getMonth();
  let y: number;
  let mo: number;
  const iso = String(raw).match(/^(\d{4})-(\d{2})(?:-\d{2})?$/);
  if (iso) {
    y = Number(iso[1]);
    mo = Number(iso[2]) - 1;
  } else {
    const parsed = new Date(`${String(raw)} 1`);
    if (Number.isNaN(parsed.getTime())) return `Start: ${String(raw)}`;
    y = parsed.getFullYear();
    mo = parsed.getMonth();
  }
  return y * 12 + mo <= current ? immediate : `${fromLabel} ${months[mo]} ${y}`;
}

function availabilityBox(profile: Profile, lang: Lang): string[] {
  const a = profile.availability ?? {};
  const de = lang === "de";
  const hours = de && a.weekly_hours_de ? a.weekly_hours_de : a.weekly_hours;
  const commit = de && a.commitment_de ? a.commitment_de : a.commitment;
  return [startLine(a.start_date, lang), ...(hours ? [hours] : []), ...(commit ? [commit] : [])];
}

type Row = Obj & { bullets?: TextRef[] };

export function resolveCv(data: CvData, appDir: string, warnings: string[], filename = "cv.content.yml") {
  const contentPath = join(appDir, filename);
  if (!existsSync(contentPath)) throw new Error(`no ${filename} in ${appDir}`);
  const profile = data.profile();
  const where = relative(data.dataDir, contentPath);
  const content = validateCvContent(loadYaml(contentPath), profile, where, warnings);
  const meta = content["meta"] as Obj & { lang: Lang; layout?: string };
  const sidebar = (content["sidebar"] ?? {}) as Obj;
  const lang = meta.lang;

  const certs = new Map((profile.certifications ?? []).map((c) => [c.id, { id: c.id, name: c.name, issuer: c.issuer, date: c.date, date_display: c.date_display, url: c.credential_url ?? "" }]));
  const chosenCerts = ((sidebar["certifications"] as string[] | undefined) ?? []).map((id) => certs.get(id));
  const profileFocus = (lang === "de" && profile.personal.current_focus_de) || profile.personal.current_focus || [];
  const currentFocus = sidebar["current_focus"] == null ? profileFocus : sidebar["current_focus"];
  const availability = sidebar["availability"] != null ? [String(sidebar["availability"])] : availabilityBox(profile, lang);

  const T = (ref: unknown, at: string): string => data.textOf(ref as TextRef, lang, `${where}: ${at}`);
  const { display } = data.library();
  const expByRef = new Map((profile.experience ?? []).map((e) => [e.id, e]));
  const experience = ((content["experience"] ?? []) as Row[]).map((row) => {
    const ref = String(row["ref"]);
    const src = expByRef.get(ref);
    if (!src) throw new Error(`${where}: experience "${ref}" is not in profile.experience`);
    return {
      title: (row["title"] as string | undefined) ?? src.title,
      company: src.company,
      company_url: src.company_url ?? "",
      // content.yml may override the profile's location string (or set "" to hide it)
      location: row["location"] !== undefined ? row["location"] : (lang === "de" && src.location_de) || src.location || "",
      start_date: src.start_date,
      end_date: src.end_date,
      employment_type: src.employment_type ?? "",
      bullets: (row.bullets ?? []).map((b, i) => T(b, `experience ${ref} bullet ${i + 1}`)),
    };
  });

  // `story` takes name, subtitle, link and tech from library/bullets/{story}.yml `display`.
  const pickLang = (v: Bilingual | undefined): string | undefined => (v && typeof v === "object" ? v[lang] : v);
  const projects = ((content["projects"] ?? []) as Row[]).map((p) => {
    const story = p["story"] as string | undefined;
    const d = story ? display.get(story) : undefined;
    if (story && !d) throw new Error(`${where}: project story "${story}" has no display block in library/bullets/`);
    return {
      name: (p["name"] as string | undefined) ?? pickLang(d?.name) ?? "",
      subtitle: (p["subtitle"] as string | undefined) ?? pickLang(d?.subtitle) ?? "",
      link: (p["link"] as string | undefined) ?? d?.link ?? "",
      period: (p["period"] as string | undefined) ?? "",
      bullets: (p.bullets ?? []).map((b, i) => T(b, `project ${story ?? String(p["name"])} bullet ${i + 1}`)),
      tech: (p["tech"] as string | undefined) ?? d?.tech ?? "",
    };
  });

  let thesis: { title: unknown; meta: unknown; bullets: string[] } | null = null;
  const t = content["thesis"] as Row | undefined;
  if (t) {
    const td = display.get("thesis");
    thesis = {
      title: t["title"] ?? td?.title,
      meta: t["meta"] ?? td?.meta?.[lang],
      bullets: (t.bullets ?? []).map((b, i) => T(b, `thesis bullet ${i + 1}`)),
    };
  }

  const defaultShow = ["contact", "education", "skills", "tools", "languages", "certifications", "awards", "current_focus"];
  return {
    meta,
    headline: T(content["headline"], "headline"),
    summary: T(content["summary"], "summary").trim(),
    projects_heading: (content["projects_heading"] as string | undefined) ?? null,
    contact: contactBlock(data, profile, lang),
    education: educationBlock(profile, lang),
    languages: languagesBlock(profile, lang),
    sidebar: {
      show: sidebar["show"] ?? defaultShow,
      skills: sidebar["skills"] ?? [],
      tools: sidebar["tools"] ?? [],
      certifications: chosenCerts,
      awards: awardsBlock(profile, content["awards"], lang),
      availability,
      current_focus: currentFocus,
    },
    experience,
    projects,
    research: ((content["research"] ?? []) as { text: string }[]).map((r) => r.text),
    thesis,
  };
}
export type CvView = ReturnType<typeof resolveCv>;

export function resolveLetter(data: CvData, appDir: string, warnings: string[]) {
  const contentPath = join(appDir, "cover-letter.content.yml");
  if (!existsSync(contentPath)) return null;
  const profile = data.profile();
  const where = relative(data.dataDir, contentPath);
  const content = validateLetterContent(loadYaml(contentPath), where, warnings);
  const meta = content["meta"] as Obj & { lang: Lang; layout?: string };
  const body = content["body"] as Obj & { blocks: Row[] };
  return {
    meta,
    contact: contactBlock(data, profile, meta.lang),
    education: educationBlock(profile, meta.lang),
    languages: languagesBlock(profile, meta.lang),
    recipient: content["recipient"] ?? {},
    date: content["date"] ?? null,
    subject: content["subject"] ?? "",
    sidebar_bewerbung: content["sidebar_bewerbung"] ?? [],
    body: {
      ...body,
      blocks: body.blocks.map((b, i) => ({
        heading: b["heading"] ?? "",
        text: data.textOf((b["lib"] != null ? b : b["text"]) as TextRef, meta.lang, `${where}: body block ${i + 1}`),
      })),
    },
    closing: content["closing"] ?? (meta.lang === "de" ? "Mit freundlichen Grüßen" : "Kind regards,"),
  };
}
export type LetterView = NonNullable<ReturnType<typeof resolveLetter>>;
