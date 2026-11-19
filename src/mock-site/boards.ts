// Job-board pages (issue #26): LinkedIn-, XING-, StepStone- and Indeed-style search and
// job pages under /boards/{site}, at the paths the real boards use, so the
// AUTOPILOT_{SITE}_BOARDS origins can point at them. LinkedIn and XING list postings;
// StepStone answers every page with a security checkpoint and Indeed with a login wall,
// so stopping a board at its first warning can be exercised.
//
// Each job page carries its data on elements (data-field), its canonical URL on the real
// board, and its apply control as data-apply: company (a link to the company's own
// application page), easy-apply (LinkedIn's Easy Apply) or board (XING's own apply
// button). As on the real boards, XING's apply button does not say where it leads
// (issue #68): /jobs/{slug}/apply is the board's own application form for some postings
// and a redirect to an ATS, a company page or the board's login for others. Postings
// marked unlisted have job pages but are not in the search results, so the #26 tests
// read the boards as before.

import { errorBox, esc, field, html, missing, notFound, page, redirect, type FieldSpec, type Reply, type Request, type Site } from "./html.ts";
import { fieldsOf, filesOf } from "./recorder.ts";

export interface BoardPosting {
  id: string;
  title: string;
  company: string;
  location: string;
  postedAt: string;
  description: string;
  /**
   * company: a link to the company's page (a path is on the mock site itself). board: the
   * board's own form, asking `questions`. redirect: the board's apply button sends the
   * browser on to `to` (a path on the mock site).
   */
  apply: { kind: "company"; url: string } | { kind: "easy-apply" } | { kind: "board"; questions?: string[] } | { kind: "redirect"; to: string };
  /** Served, but not in the search results. */
  unlisted?: boolean;
}

/** The screening question on XING's own forms that the test answer bank answers. */
export const BOARD_FORM_QUESTION = "Are you legally authorized to work in Germany?";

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
    {
      // Its "company website" is a careers page whose only way to apply is LinkedIn's Easy Apply (#68).
      id: "4003",
      title: "Werkstudent KI-Engineering (m/w/d)",
      company: "Lindo Analytics GmbH",
      location: "Munich, Germany",
      postedAt: "2026-11-13",
      description: DESCRIPTION,
      apply: { kind: "company", url: "/careers/lindo/jobs/77" },
      unlisted: true,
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
      apply: { kind: "board", questions: [BOARD_FORM_QUESTION] },
    },
    {
      id: "5002",
      title: "Werkstudent Software Engineering KI (m/w/d)",
      company: "Nordlicht Robotics GmbH",
      location: "Hamburg, Germany",
      postedAt: "2026-11-11",
      description: DESCRIPTION,
      apply: { kind: "board", questions: [BOARD_FORM_QUESTION] },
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
    // Issue #68: the same apply button, leading somewhere else for each posting.
    {
      id: "5004",
      title: "Werkstudent ML Engineering (m/w/d)",
      company: "MockCo",
      location: "Nuremberg, Germany",
      postedAt: "2026-11-12",
      description: DESCRIPTION,
      apply: { kind: "redirect", to: "/greenhouse/mockco/jobs/1001" },
      unlisted: true,
    },
    {
      id: "5005",
      title: "Werkstudent Data Engineering (m/w/d)",
      company: "Mock GmbH",
      location: "Munich, Germany",
      postedAt: "2026-11-12",
      description: DESCRIPTION,
      apply: { kind: "redirect", to: "/personio/mockgmbh/job/3001" },
      unlisted: true,
    },
    {
      id: "5006",
      title: "Werkstudent Computer Vision Engineer (m/w/d)",
      company: "Nordlicht Robotics GmbH",
      location: "Hamburg, Germany",
      postedAt: "2026-11-12",
      description: DESCRIPTION,
      apply: { kind: "redirect", to: "/careers/nordlicht/jobs/88" },
      unlisted: true,
    },
    {
      id: "5007",
      title: "Werkstudent NLP (m/w/d)",
      company: "Nordlicht Robotics GmbH",
      location: "Hamburg, Germany",
      postedAt: "2026-11-12",
      description: DESCRIPTION,
      apply: { kind: "board", questions: [BOARD_FORM_QUESTION, "Warum möchtest du ausgerechnet bei Nordlicht arbeiten?"] },
      unlisted: true,
    },
    {
      id: "5008",
      title: "Werkstudent ML Ops (m/w/d)",
      company: "Nordlicht Robotics GmbH",
      location: "Hamburg, Germany",
      postedAt: "2026-11-12",
      description: DESCRIPTION,
      apply: { kind: "redirect", to: "/boards/xing/login?dest=apply" },
      unlisted: true,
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

export async function boards(req: Request, mock: Site, rest: string[]): Promise<Reply> {
  const [site, ...path] = rest;
  if (site === "xing" && path[0] === "jobs" && path[2] === "apply") return xingApply(req, mock, path.slice(1));
  if (req.method !== "GET") return notFound();
  const prefix = `/boards/${site ?? ""}`;
  switch (site) {
    case "linkedin": {
      if (path[0] !== "jobs") return notFound();
      if (path[1] === "search" && path.length === 2) return searchPage("linkedin", prefix, req);
      const posting = path[1] === "view" && path.length === 3 ? BOARD_POSTINGS.linkedin.find((p) => p.id === path[2]) : undefined;
      return posting ? jobPage("linkedin", posting, req, prefix) : notFound();
    }
    case "xing": {
      if (path[0] === "login" && path.length === 1) return signIn("xing", `${prefix}/login`);
      if (path[0] !== "jobs" || path.length !== 2) return notFound();
      if (path[1] === "search") return searchPage("xing", prefix, req);
      const posting = BOARD_POSTINGS.xing.find((p) => path[1] === xingSlug(p));
      return posting ? jobPage("xing", posting, req, prefix) : notFound();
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
    .filter((p) => p.unlisted !== true)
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

function jobPage(site: "linkedin" | "xing", p: BoardPosting, req: Request, prefix: string): Reply {
  let apply: string;
  switch (p.apply.kind) {
    case "company": {
      const url = p.apply.url.startsWith("/") ? `${req.origin}${p.apply.url}` : p.apply.url;
      apply = `<a data-apply="company" href="${esc(url)}" aria-label="Apply on company website">Apply</a>`;
      break;
    }
    case "easy-apply":
      apply = `<button type="button" data-apply="easy-apply" aria-label="Easy Apply to ${esc(p.title)} at ${esc(p.company)}">Easy Apply</button>`;
      break;
    case "board":
    case "redirect":
      // The same button either way: the page does not say where it leads.
      apply = `<a data-apply="board" href="${esc(`${prefix}/jobs/${xingSlug(p)}/apply`)}">Jetzt bewerben</a>`;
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

/** A board's login page, with a password field. */
function signIn(site: string, action: string): Reply {
  return html(
    page({
      title: "Log in",
      kind: "sign-in",
      brand: BRAND[site],
      body: `<h1>Log in to apply</h1><form action="${esc(action)}" method="post"><label for="email">E-Mail</label><input id="email" type="email" name="email"><label for="password">Passwort</label><input id="password" type="password" name="password"><button type="submit">Einloggen</button></form>`,
    }),
  );
}

/** XING's apply button (issue #68): the board's own form, or a redirect elsewhere. */
async function xingApply(req: Request, mock: Site, path: string[]): Promise<Reply> {
  const [slug, , action, ...extra] = path;
  const posting = BOARD_POSTINGS.xing.find((p) => slug === xingSlug(p));
  if (!posting || extra.length > 0) return notFound();
  const apply = posting.apply;
  if (apply.kind === "redirect") return action === undefined && req.method === "GET" ? redirect(apply.to, 302) : notFound();
  if (apply.kind !== "board") return notFound();
  const base = `/boards/xing/jobs/${xingSlug(posting)}/apply`;
  const specs = boardFields(apply.questions ?? []);
  if (action === undefined && req.method === "GET") return html(boardForm(posting, base, specs, {}, []));
  if (action === undefined && req.method === "POST") {
    const form = await req.form();
    const fields = fieldsOf(form);
    const files = await filesOf(form);
    const problems = missing(specs, fields, files.map((f) => f.field));
    if (problems.length > 0) {
      mock.recorder.event("board", posting.id, "invalid", problems.join("; "));
      return html(boardForm(posting, base, specs, fields, problems), 422);
    }
    const submission = mock.recorder.submit({ flow: "board", company: posting.company, job: posting.id, fields, files });
    return redirect(`${base}/confirmation?application=${submission.id}`);
  }
  if (action === "confirmation" && req.method === "GET") {
    return html(
      page({
        title: "Bewerbung gesendet",
        kind: "application-sent",
        brand: BRAND["xing"],
        body: `<h1>Deine Bewerbung wurde gesendet</h1><p>${esc(posting.company)} hat deine Bewerbung für ${esc(posting.title)} erhalten.</p>`,
      }),
    );
  }
  return notFound();
}

function boardFields(questions: string[]): FieldSpec[] {
  return [
    { name: "first_name", label: "Vorname", required: true },
    { name: "last_name", label: "Nachname", required: true },
    { name: "email", label: "E-Mail", type: "email", required: true },
    { name: "cv", label: "Lebenslauf", type: "file", required: true, accept: ".pdf" },
    ...questions.map((q, i): FieldSpec => ({ name: `question_${i + 1}`, label: q, type: "textarea", required: true })),
  ];
}

function boardForm(p: BoardPosting, base: string, specs: FieldSpec[], values: Record<string, string>, problems: string[]): string {
  return page({
    title: `Bewerbung: ${p.title}`,
    kind: "board-application-form",
    brand: BRAND["xing"],
    body: `<h1>Bewerbung: ${esc(p.title)}</h1><p>${esc(p.company)} · über XING</p>
${errorBox(problems)}
<form id="board_application" method="post" action="${esc(base)}" enctype="multipart/form-data">
${specs.map((s) => field(s, values[s.name] ?? "")).join("\n")}
<button type="submit">Bewerbung absenden</button>
</form>`,
  });
}
