// Personio-style flow: one page with a single attachments slot (so several documents
// must be merged into one PDF), the cover letter as a text field, custom screening
// questions, a privacy consent and a fake Turnstile CAPTCHA that is always shown.
// Success keeps the URL: the same page answers with `data-application-state="submitted"`.

import {
  errorBox,
  esc,
  captchaPassed,
  fakeCaptcha,
  field,
  html,
  missing,
  notFound,
  page,
  type FieldSpec,
  type Reply,
  type Request,
  type Site,
} from "./html.ts";
import { fieldsOf, filesOf } from "./recorder.ts";

export const PERSONIO_ACCOUNT = "mockgmbh";
const COMPANY = "Mock GmbH";
const BRAND = "#1f2a44";

export const PERSONIO_JOBS: Record<string, { title: string }> = {
  "3001": { title: "Werkstudent Robotics Software (m/w/d)" },
};

const FIELDS: FieldSpec[] = [
  { name: "first_name", label: "Vorname / First name", required: true },
  { name: "last_name", label: "Nachname / Last name", required: true },
  { name: "email", label: "E-Mail", type: "email", required: true },
  { name: "phone", label: "Telefon / Phone", type: "tel" },
  {
    name: "documents",
    label: "Anlagen (one file: CV, cover letter and certificates in one PDF)",
    type: "file",
    required: true,
    accept: ".pdf",
  },
  { name: "message", label: "Anschreiben / Cover letter", type: "textarea", required: true },
  { name: "salary_expectations", label: "Gehaltsvorstellung / Salary expectations" },
  { name: "available_from", label: "Frühester Eintrittstermin / Earliest start date", required: true },
  {
    name: "weekly_hours",
    label: "Wie viele Stunden pro Woche können Sie arbeiten? / Hours per week",
    type: "select",
    required: true,
    options: ["10", "15", "20"],
  },
  {
    name: "ros_experience",
    label: "Wie viele Jahre Erfahrung haben Sie mit ROS 2? / Years of ROS 2 experience",
    required: true,
  },
  {
    name: "recruiting_channel",
    label: "Wie sind Sie auf uns aufmerksam geworden? / How did you find us?",
    type: "select",
    options: ["Website", "LinkedIn", "StepStone", "Bundesagentur für Arbeit", "Other"],
  },
  {
    name: "privacy_policy_accepted",
    label: "Ich akzeptiere die Datenschutzerklärung / I accept the privacy policy",
    type: "checkbox",
    required: true,
  },
];

function base(job: string): string {
  return `/personio/${PERSONIO_ACCOUNT}/job/${job}`;
}

export async function personio(req: Request, site: Site, rest: string[]): Promise<Reply> {
  const [account, section, jobId, ...extra] = rest;
  if (account !== PERSONIO_ACCOUNT) return notFound();
  if (section === undefined) return req.method === "GET" ? listPage() : notFound();
  if (section !== "job" || jobId === undefined || extra.length > 0) return notFound();
  const job = PERSONIO_JOBS[jobId];
  if (job === undefined) return notFound();
  if (req.method === "GET") return html(formPage(jobId, job.title, site, {}, []));
  if (req.method !== "POST") return notFound();

  const form = await req.form();
  const fields = fieldsOf(form, ["fake_captcha"]);
  const files = await filesOf(form);
  const problems = missing(FIELDS, fields, files.map((f) => f.field));
  if (files.filter((f) => f.field === "documents").length > 1) {
    problems.push("Only one file can be uploaded");
  }
  if (!captchaPassed(site, "personio", jobId, form.get("fake_captcha"))) {
    site.recorder.event("personio", jobId, "captcha-missing");
    problems.push("Please confirm that you are human");
  }
  if (problems.length > 0) {
    site.recorder.event("personio", jobId, "invalid", problems.join("; "));
    return html(formPage(jobId, job.title, site, fields, problems), 422);
  }
  const submission = site.recorder.submit({ flow: "personio", company: COMPANY, job: jobId, fields, files });
  const to = fields["email"];
  if (to !== undefined) {
    site.mailbox.deliver({
      from: `no-reply@${PERSONIO_ACCOUNT}.jobs.personio.mock`,
      to,
      subject: `Ihre Bewerbung bei ${COMPANY}`,
      text: `Vielen Dank für Ihre Bewerbung als ${job.title}. Wir melden uns bei Ihnen.\n`,
    });
  }
  return html(
    page({
      title: `${job.title} - ${COMPANY}`,
      kind: "success",
      brand: BRAND,
      main: { "data-application-state": "submitted", "data-application-id": submission.id },
      body: `<h1>${esc(job.title)}</h1><p>Vielen Dank! Wir haben Ihre Bewerbung erhalten.</p>`,
    }),
  );
}

function listPage(): Reply {
  const jobs = Object.entries(PERSONIO_JOBS)
    .map(([id, job]) => `<li><a href="${base(id)}">${esc(job.title)}</a></li>`)
    .join("");
  return html(page({ title: `Jobs bei ${COMPANY}`, kind: "board", brand: BRAND, body: `<h1>Offene Stellen</h1><ul>${jobs}</ul>` }));
}

function formPage(jobId: string, title: string, site: Site, values: Record<string, string>, problems: string[]): string {
  return page({
    title: `${title} - ${COMPANY}`,
    kind: "application-form",
    brand: BRAND,
    main: { "data-application-state": "open" },
    body: `<h1>${esc(title)}</h1><p>${COMPANY} · Hof, Deutschland</p>
${errorBox(problems)}
<form id="application" method="post" action="${base(jobId)}" enctype="multipart/form-data">
${FIELDS.map((f) => field(f, values[f.name] ?? "")).join("\n")}
${fakeCaptcha("turnstile", site.captchaToken, site.captchaSolved.has(`personio:${jobId}`))}
<div><button type="submit">Bewerbung absenden</button></div>
</form>`,
  });
}
