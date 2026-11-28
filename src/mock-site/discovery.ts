// The discovery side of the mock application site (issue #73): the public job APIs the
// pipeline's Greenhouse, Workday and Personio adapters read, listing the mock site's own
// postings (Greenhouse 1001 to 1003, Workday 2001 and 2002, Personio 3001), so the
// acceptance run discovers them through the real adapters with AUTOPILOT_*_API pointed
// here:
//
//   AUTOPILOT_GREENHOUSE_API={site}/api/greenhouse/v1     GET  /boards/mockco/jobs?content=true
//   AUTOPILOT_WORKDAY_API={site}/api/workday              POST /wday/cxs/mockcorp/External/jobs
//                                                         GET  /wday/cxs/mockcorp/External/job/...
//   AUTOPILOT_PERSONIO_API={site}/api/personio/{board}    GET  /mockgmbh/xml
//
// Apply URLs name the real hosts (job-boards.greenhouse.io, mockcorp.wd3.myworkdayjobs.com,
// mockgmbh.jobs.personio.de), as the real APIs do; AUTOPILOT_{SYSTEM}_BOARDS puts the mock
// site in their place. Every posting is dated two days before the site's clock, so it
// stays fresh whenever the acceptance run is started.

import { esc, json, listed, notFound, type Reply, type Request, type Site } from "./html.ts";
import { GREENHOUSE_BOARD, GREENHOUSE_JOBS } from "./greenhouse.ts";
import { PERSONIO_ACCOUNT, PERSONIO_JOBS } from "./personio.ts";
import { WORKDAY_JOBS, WORKDAY_SITE, WORKDAY_TENANT } from "./workday.ts";

/** The board each source is read as, in the form search.yml names it. */
export const DISCOVERY_SOURCES = [
  { system: "greenhouse", board: GREENHOUSE_BOARD, company: "MockCo" },
  { system: "workday", board: `https://${WORKDAY_TENANT}.wd3.myworkdayjobs.com/${WORKDAY_SITE}`, company: "MockCorp" },
  { system: "personio", board: PERSONIO_ACCOUNT, company: "Mock GmbH" },
] as const;

const STUDENT =
  "Support our team for 16 to 20 hours per week during the semester, hybrid in the office. You build machine learning pipelines in Python and evaluate models with us. English is our working language. Start: ab sofort.";

interface ApiPosting {
  id: string;
  title: string;
  location: string;
  description: string;
}

export const DISCOVERY_POSTINGS: { greenhouse: ApiPosting[]; workday: ApiPosting[]; personio: ApiPosting[] } = {
  greenhouse: Object.entries(GREENHOUSE_JOBS).map(([id, job]) => ({ id, title: job.title, location: "Nuremberg, Germany", description: STUDENT })),
  workday: Object.entries(WORKDAY_JOBS).map(([id, job]) => ({ id, title: job.title, location: "Nuremberg", description: STUDENT })),
  personio: Object.entries(PERSONIO_JOBS).map(([id, job]) => ({
    id,
    title: job.title,
    location: "Munich",
    description: `${STUDENT} Gute Deutschkenntnisse (B2) sind ein Plus.`,
  })),
};

/** The apply URL each API gives, on the real host. */
export function realApplyUrl(system: "greenhouse" | "workday" | "personio", id: string): string {
  switch (system) {
    case "greenhouse":
      return `https://job-boards.greenhouse.io/${GREENHOUSE_BOARD}/jobs/${id}`;
    case "workday":
      return `https://${WORKDAY_TENANT}.wd3.myworkdayjobs.com/${WORKDAY_SITE}/job/${id}/apply`;
    case "personio":
      return `https://${PERSONIO_ACCOUNT}.jobs.personio.de/job/${id}`;
  }
}

function workdayPath(p: ApiPosting): string {
  return `/job/Nuremberg/${p.title.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "")}_${p.id}`;
}

/** `/api/{system}/...`: rest is the path after /api. */
export async function discoveryApi(req: Request, site: Site, rest: string[]): Promise<Reply> {
  const posted = new Date(site.now().getTime() - 2 * 86_400_000);
  const [system, ...path] = rest;

  if (system === "greenhouse" && req.method === "GET") {
    const [version, boards, board, jobs, ...extra] = path;
    if (version !== "v1" || boards !== "boards" || board !== GREENHOUSE_BOARD || jobs !== "jobs" || extra.length > 0) return notFound();
    const page = Number(req.url.searchParams.get("page") ?? "1");
    const list = page === 1 ? DISCOVERY_POSTINGS.greenhouse.filter((p) => listed(site, `greenhouse:${p.id}`)) : [];
    return json({
      jobs: list.map((p) => ({
        id: Number(p.id),
        title: p.title,
        company_name: "MockCo",
        absolute_url: realApplyUrl("greenhouse", p.id),
        location: { name: p.location },
        first_published: posted.toISOString(),
        updated_at: posted.toISOString(),
        // The real API escapes the HTML once more.
        content: esc(`<p>${esc(p.description)}</p>`),
      })),
      meta: { total: DISCOVERY_POSTINGS.greenhouse.filter((p) => listed(site, `greenhouse:${p.id}`)).length },
    });
  }

  if (system === "workday") {
    const [wday, cxs, tenant, siteName, ...tail] = path;
    if (wday !== "wday" || cxs !== "cxs" || tenant !== WORKDAY_TENANT || siteName !== WORKDAY_SITE) return notFound();
    if (tail.length === 1 && tail[0] === "jobs" && req.method === "POST") {
      const shown = DISCOVERY_POSTINGS.workday.filter((p) => listed(site, `workday:${p.id}`));
      return json({
        total: shown.length,
        jobPostings: shown.map((p) => ({
          title: p.title,
          externalPath: workdayPath(p),
          locationsText: p.location,
          postedOn: "Posted 2 Days Ago",
          remoteType: "Hybrid",
          bulletFields: [p.id],
        })),
      });
    }
    const posting = DISCOVERY_POSTINGS.workday.find((p) => `/${tail.join("/")}` === workdayPath(p));
    if (posting === undefined || req.method !== "GET") return notFound();
    return json({
      jobPostingInfo: {
        id: `mc${posting.id}`,
        title: posting.title,
        jobDescription: `<p>${esc(posting.description)}</p>`,
        location: posting.location,
        startDate: posted.toISOString().slice(0, 10),
        timeType: "Part time",
        remoteType: "Hybrid",
        jobReqId: posting.id,
        externalUrl: realApplyUrl("workday", posting.id),
      },
      hiringOrganization: { name: "MockCorp", url: "" },
    });
  }

  if (system === "personio" && req.method === "GET") {
    const [account, xml, ...extra] = path;
    if (account !== PERSONIO_ACCOUNT || xml !== "xml" || extra.length > 0) return notFound();
    const positions = DISCOVERY_POSTINGS.personio
      .filter((p) => listed(site, `personio:${p.id}`))
      .map(
        (p) => `<position>
<id>${esc(p.id)}</id>
<subcompany>Mock GmbH</subcompany>
<office>${esc(p.location)}</office>
<name>${esc(p.title)}</name>
<jobDescriptions><jobDescription><name>Deine Aufgaben</name><value><![CDATA[<p>${esc(p.description)}</p>]]></value></jobDescription></jobDescriptions>
<employmentType>working_student</employmentType>
<schedule>part-time</schedule>
<createdAt>${posted.toISOString()}</createdAt>
</position>`,
      )
      .join("\n");
    return {
      status: 200,
      headers: { "content-type": "application/xml; charset=utf-8" },
      body: `<?xml version="1.0" encoding="UTF-8"?>\n<workzag-jobs>\n${positions}\n</workzag-jobs>\n`,
    };
  }
  return notFound();
}
