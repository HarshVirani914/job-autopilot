// Company careers pages without a runbook (issue #68), where a job-board posting's apply
// button can lead: one that asks for an application by email (an unknown page for the
// autopilot), and one whose only way to apply is LinkedIn's Easy Apply.

import { html, notFound, page, type Reply, type Request } from "./html.ts";

export function careers(req: Request, rest: string[]): Reply {
  if (req.method !== "GET") return notFound();
  const [company, section, id, ...extra] = rest;
  if (section !== "jobs" || extra.length > 0) return notFound();
  if (company === "nordlicht" && id === "88") {
    return html(
      page({
        title: "Karriere bei Nordlicht Robotics",
        kind: "company-careers",
        brand: "#0f766e",
        body: "<h1>Werkstudent Computer Vision Engineer (m/w/d)</h1><p>Schick uns deine Unterlagen per E-Mail an jobs@nordlicht-robotics.example.</p>",
      }),
    );
  }
  if (company === "lindo" && id === "77") {
    return html(
      page({
        title: "Careers at Lindo Analytics",
        kind: "company-careers",
        brand: "#7c3aed",
        body: '<h1>Werkstudent KI-Engineering (m/w/d)</h1><p>We take applications through LinkedIn only.</p><a data-apply="linkedin" href="/boards/linkedin/jobs/view/4002/">Apply with LinkedIn</a>',
      }),
    );
  }
  return notFound();
}
