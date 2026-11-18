// Job-board pages (issue #26): LinkedIn-, XING-, StepStone- and Indeed-style search and
// job pages under /boards/{site}, at the paths the real boards use, so the
// AUTOPILOT_{SITE}_BOARDS origins can point at them. Only reading is mocked: nothing can
// be applied to here. LinkedIn and XING list postings; StepStone answers every page with
// a security checkpoint and Indeed with a login wall, so stopping a board at its first
// warning can be exercised.
//
// Each job page carries its data on elements (data-field), its canonical URL on the real
// board, and its apply control as data-apply: company (a link to the company's own
// application page), easy-apply (LinkedIn's Easy Apply) or board (apply on the board).

import { esc, html, notFound, page, type Reply, type Request } from "./html.ts";

export interface BoardPosting {
  id: string;
  title: string;
  company: string;
  location: string;
  postedAt: string;
  description: string;
  apply: { kind: "company"; url: string } | { kind: "easy-apply" } | { kind: "board" };
}

const DESCRIPTION =
  "Support our team for 16 to 20 hours per week during the semester. You build machine learning pipelines in Python and evaluate models with us. Start: ab sofort.";

export const BOARD_POSTINGS: { linkedin: BoardPosting[]; xing: BoardPosting[] } = {
  linkedin: [
    {
      id: "4001",
      title: "Werkstudent Machine Learning (m/w/d)",
      company: "MockCo",
      location: "Nuremberg, Germany",
      postedAt: "2026-11-12",
      description: DESCRIPTION,
      apply: { kind: "company", url: "https://job-boards.greenhouse.io/mockco/jobs/1001" },
    },
    {
      id: "4002",
      title: "Working Student AI Engineering (m/f/d)",
      company: "Lindo Analytics GmbH",
      location: "Munich, Germany",
      postedAt: "2026-11-13",
      description: DESCRIPTION,
      apply: { kind: "easy-apply" },
    },
  ],
  xing: [
    {
      id: "5001",
      title: "Werkstudent Data Science (m/w/d)",
      company: "Nordlicht Robotics GmbH",
      location: "Hamburg, Germany",
      postedAt: "2026-11-12",
      description: DESCRIPTION,
      apply: { kind: "board" },
    },
    {
      id: "5002",
      title: "Werkstudent Software Engineering KI (m/w/d)",
      company: "Nordlicht Robotics GmbH",
      location: "Hamburg, Germany",
      postedAt: "2026-11-11",
      description: DESCRIPTION,
      apply: { kind: "board" },
    },
    {
      id: "5003",
      title: "Junior AI Engineer",
      company: "MockCo",
      location: "Nuremberg, Germany",
      postedAt: "2026-11-10",
      description: DESCRIPTION,
      apply: { kind: "company", url: "https://job-boards.greenhouse.io/mockco/jobs/1003" },
    },
  ],
};

/** The posting's canonical page on the real board. */
export function canonicalUrl(site: "linkedin" | "xing", p: BoardPosting): string {
  return site === "linkedin" ? `https://www.linkedin.com/jobs/view/${p.id}/` : `https://www.xing.com/jobs/${xingSlug(p)}`;
}

function xingSlug(p: BoardPosting): string {
  const city = p.location.split(",")[0]?.toLowerCase() ?? "";
  const title = p.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return `${city}-${title}-${p.id}`;
}

const BRAND: Record<string, string> = { linkedin: "#0a66c2", xing: "#006567", stepstone: "#0c2577", indeed: "#2557a7" };

export function boards(req: Request, rest: string[]): Reply {
  if (req.method !== "GET") return notFound();
  const [site, ...path] = rest;
  const prefix = `/boards/${site ?? ""}`;
  switch (site) {
    case "linkedin": {
      if (path[0] !== "jobs") return notFound();
      if (path[1] === "search" && path.length === 2) return searchPage("linkedin", prefix, req);
      const posting = path[1] === "view" && path.length === 3 ? BOARD_POSTINGS.linkedin.find((p) => p.id === path[2]) : undefined;
      return posting ? jobPage("linkedin", posting) : notFound();
    }
    case "xing": {
      if (path[0] !== "jobs" || path.length !== 2) return notFound();
      if (path[1] === "search") return searchPage("xing", prefix, req);
      const posting = BOARD_POSTINGS.xing.find((p) => path[1] === xingSlug(p));
      return posting ? jobPage("xing", posting) : notFound();
    }
    case "stepstone":
      return html(
        page({
          title: "Sicherheitsüberprüfung",
          kind: "checkpoint",
          brand: BRAND["stepstone"],
          body: '<h1>Bitte bestätigen Sie, dass Sie kein Roboter sind</h1><p class="notice">Wir haben ungewöhnliche Aktivitäten festgestellt.</p>',
        }),
      );
    case "indeed":
      return html(
        page({
          title: "Sign in",
          kind: "sign-in",
          brand: BRAND["indeed"],
          body: '<h1>Sign in to continue</h1><form action="/boards/indeed/account/login" method="post"><label for="email">Email address</label><input id="email" type="email" name="email"><button type="submit">Continue</button></form>',
        }),
      );
    default:
      return notFound();
  }
}

function searchPage(site: "linkedin" | "xing", prefix: string, req: Request): Reply {
  const keywords = req.url.searchParams.get("keywords") ?? "";
  const items = BOARD_POSTINGS[site]
    .map((p) => {
      const href = site === "linkedin" ? `${prefix}/jobs/view/${p.id}/` : `${prefix}/jobs/${xingSlug(p)}`;
      return `<li data-job-id="${esc(p.id)}"><a href="${esc(href)}">${esc(p.title)}</a> · ${esc(p.company)} · ${esc(p.location)}</li>`;
    })
    .join("");
  return html(
    page({
      title: `${keywords} jobs`,
      kind: "search-results",
      brand: BRAND[site],
      body: `<h1>Jobs for “${esc(keywords)}”</h1><ul>${items}</ul>`,
    }),
  );
}

function jobPage(site: "linkedin" | "xing", p: BoardPosting): Reply {
  let apply: string;
  switch (p.apply.kind) {
    case "company":
      apply = `<a data-apply="company" href="${esc(p.apply.url)}" aria-label="Apply on company website">Apply</a>`;
      break;
    case "easy-apply":
      apply = `<button type="button" data-apply="easy-apply" aria-label="Easy Apply to ${esc(p.title)} at ${esc(p.company)}">Easy Apply</button>`;
      break;
    case "board":
      apply = '<button type="button" data-apply="board">Schnellbewerbung</button>';
      break;
  }
  return html(
    page({
      title: p.title,
      kind: "job",
      brand: BRAND[site],
      main: { "data-job-id": p.id, "data-canonical": canonicalUrl(site, p) },
      body: `<h1 data-field="title">${esc(p.title)}</h1>
<p><span data-field="company">${esc(p.company)}</span> · <span data-field="location">${esc(p.location)}</span> · posted <time data-field="posted" datetime="${esc(p.postedAt)}">${esc(p.postedAt)}</time></p>
<section data-field="description"><p>${esc(p.description)}</p></section>
${apply}`,
    }),
  );
}
