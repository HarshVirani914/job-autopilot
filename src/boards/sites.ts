// The job boards the logged-in browser reads: which hosts belong to which board, the search
// pages discovery opens, and whether a URL is a board's own page or a company's application page.
// The URL shapes are the boards' public pages, checked by hand only and never by code.

import { SITES, type Site } from "../pacing/config.ts";

export { SITES, type Site };

/** Each board's hosts; a subdomain of one counts too (de.indeed.com, login.xing.com). */
export const SITE_HOSTS: Record<Site, string[]> = {
  linkedin: ["linkedin.com", "lnkd.in"],
  xing: ["xing.com"],
  stepstone: ["stepstone.de", "stepstone.at", "stepstone.com"],
  indeed: ["indeed.com", "indeed.de"],
};

/** The origin each board's pages are served from (search and job pages). */
export const SITE_ORIGINS: Record<Site, string> = {
  linkedin: "https://www.linkedin.com",
  xing: "https://www.xing.com",
  stepstone: "https://www.stepstone.de",
  indeed: "https://de.indeed.com",
};

/** Origins that take the place of a board's own (tests and the acceptance run use the mock site). Settings: see docs/reference.md. */
export type SiteOrigins = Partial<Record<string, string>>;

/** One search to run on a board: keywords, place and how recent a posting must be. */
export interface BoardSearch {
  keywords: string;
  location: string;
  /** Only postings published within this many days are asked for. */
  postedWithinDays: number;
}

/** The search results page of one search on one board. */
export function searchUrl(site: Site, search: BoardSearch, origins: SiteOrigins = {}): string {
  const days = Math.max(1, Math.round(search.postedWithinDays));
  let url: URL;
  switch (site) {
    case "linkedin":
      url = new URL("/jobs/search/", SITE_ORIGINS.linkedin);
      url.searchParams.set("keywords", search.keywords);
      url.searchParams.set("location", search.location);
      // Time posted, in seconds.
      url.searchParams.set("f_TPR", `r${days * 86400}`);
      break;
    case "xing":
      url = new URL("/jobs/search", SITE_ORIGINS.xing);
      url.searchParams.set("keywords", search.keywords);
      url.searchParams.set("location", search.location);
      break;
    case "stepstone":
      url = new URL(`/jobs/${slug(search.keywords)}/in-${slug(search.location)}`, SITE_ORIGINS.stepstone);
      // Published within: StepStone takes 1 or 7 days.
      url.searchParams.set("ag", days <= 1 ? "age_1" : "age_7");
      break;
    case "indeed":
      url = new URL("/jobs", SITE_ORIGINS.indeed);
      url.searchParams.set("q", search.keywords);
      url.searchParams.set("l", search.location);
      url.searchParams.set("fromage", String(Math.min(days, 14)));
      break;
  }
  return withOrigin(site, url.toString(), origins);
}

/** `url` with the board's own origin replaced by its configured one, when it has one. */
export function withOrigin(site: Site, url: string, origins: SiteOrigins): string {
  const origin = origins[site];
  if (!origin) return url;
  const u = new URL(url);
  // Already on the configured origin (and its path prefix): nothing to replace.
  const o = URL.canParse(origin) ? new URL(origin) : null;
  const prefix = o ? o.pathname.replace(/\/+$/, "") : "";
  if (o && u.host === o.host && prefix !== "" && (u.pathname === prefix || u.pathname.startsWith(`${prefix}/`))) return url;
  return `${origin.replace(/\/+$/, "")}${u.pathname}${u.search}`;
}

/** The board `url` belongs to, by its host or by a configured origin; null for any other page. */
export function siteOfUrl(url: string, origins: SiteOrigins = {}): Site | null {
  if (!URL.canParse(url)) return null;
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  for (const site of SITES) {
    if (SITE_HOSTS[site].some((h) => host === h || host.endsWith(`.${h}`))) return site;
  }
  for (const site of SITES) {
    const origin = origins[site];
    if (!origin || !URL.canParse(origin)) continue;
    const o = new URL(origin);
    const prefix = o.pathname.replace(/\/+$/, "");
    if (u.host === o.host && (prefix === "" || u.pathname === prefix || u.pathname.startsWith(`${prefix}/`))) return site;
  }
  return null;
}

/**
 * Whether opening `url` on a board is a search results page or a job page: the two have
 * budgets of their own (pipeline.yml caps), so a permit from use_site names which it is for.
 */
export function pageKind(site: Site, url: string): "search" | "view" {
  if (!URL.canParse(url)) return "view";
  const u = new URL(url);
  const path = u.pathname;
  if (/(^|\/)jobs\/search/i.test(path)) return "search";
  if (site === "stepstone" && /\/jobs\/[^/]+\/in-/i.test(path)) return "search";
  if (site === "indeed" && (/(^|\/)jobs\/?$/i.test(path) || (/\/jobs\/?$/i.test(path) && u.searchParams.has("q")))) return "search";
  return "view";
}

/** Whether `url` is on LinkedIn, applied to only through Easy Apply when nothing else is offered. */
export function isLinkedInUrl(url: string, origins: SiteOrigins = {}): boolean {
  return siteOfUrl(url, origins) === "linkedin";
}

function slug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replaceAll("ä", "ae")
    .replaceAll("ö", "oe")
    .replaceAll("ü", "ue")
    .replaceAll("ß", "ss")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** The company application page a posting links to, or why the given one is not one. */
export function companyPage(url: string | null, origins: SiteOrigins): { url: string | null; note: string | null } {
  if (url === null) return { url: null, note: null };
  const trimmed = url.trim();
  if (!URL.canParse(trimmed) || !/^https?:$/.test(new URL(trimmed).protocol)) {
    return { url: null, note: `company_apply_url ${url} is not a web address` };
  }
  const board = siteOfUrl(trimmed, origins);
  if (board !== null) {
    return { url: null, note: `company_apply_url ${url} is a ${board} page, not the company's own; give the page the link leads to` };
  }
  return { url: trimmed, note: null };
}
