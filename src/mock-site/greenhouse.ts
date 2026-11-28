// Greenhouse-style flow: one page with personal fields, CV and cover letter uploads,
// screening questions and optional demographic questions. The form holds a hidden
// duplicate Submit button before the real one; it posts elsewhere, answers with
// thank-you wording on a page that is not the confirmation, and records nothing.
// Success is the `/confirmation` URL. A closed posting redirects to the board with
// `?error=true`, as Greenhouse does.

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
  redirect,
  type FieldSpec,
  type Reply,
  type Request,
  type Site,
} from "./html.ts";
import { fieldsOf, filesOf } from "./recorder.ts";

export const GREENHOUSE_BOARD = "mockco";
const COMPANY = "MockCo";
const BRAND = "#24a47f";

interface Job {
  title: string;
  open: boolean;
  captcha: boolean;
}

export const GREENHOUSE_JOBS: Record<string, Job> = {
  "1001": { title: "Werkstudent Machine Learning (m/w/d)", open: true, captcha: false },
  "1002": { title: "AI Research Intern", open: false, captcha: false },
  "1003": { title: "Junior AI Engineer", open: true, captcha: true },
};

const FIELDS: FieldSpec[] = [
  { name: "first_name", label: "First Name", required: true },
  { name: "last_name", label: "Last Name", required: true },
  { name: "email", label: "Email", type: "email", required: true },
  { name: "phone", label: "Phone", type: "tel", required: true },
  { name: "resume", label: "Resume/CV", type: "file", required: true, accept: ".pdf,.doc,.docx" },
  { name: "cover_letter", label: "Cover Letter", type: "file", accept: ".pdf,.doc,.docx" },
  {
    name: "question_work_authorization",
    label: "Are you legally authorized to work in Germany?",
    type: "select",
    required: true,
    options: ["Yes", "No"],
  },
  { name: "question_notice_period", label: "What is your notice period or earliest start date?", required: true },
  { name: "question_salary", label: "What are your salary expectations (EUR per year)?" },
  {
    name: "question_how_heard",
    label: "How did you hear about this job?",
    type: "select",
    options: ["Company website", "LinkedIn", "Job board", "Referral", "Other"],
  },
  {
    name: "demographic_gender",
    label: "Gender (voluntary)",
    type: "select",
    options: ["Female", "Male", "Non-binary", "Decline to self-identify"],
  },
];

function base(job: string): string {
  return `/greenhouse/${GREENHOUSE_BOARD}/jobs/${job}`;
}

export async function greenhouse(req: Request, site: Site, rest: string[]): Promise<Reply> {
  const [board, section, jobId, action, ...extra] = rest;
  if (board !== GREENHOUSE_BOARD) return notFound();
  if (section === undefined) return req.method === "GET" ? boardPage(req) : notFound();
  if (section !== "jobs" || jobId === undefined || extra.length > 0) return notFound();
  const job = GREENHOUSE_JOBS[jobId];
  if (job === undefined) return notFound();

  if (!job.open) {
    site.recorder.event("greenhouse", jobId, "closed-posting");
    return redirect(`/greenhouse/${GREENHOUSE_BOARD}?error=true`, 302);
  }

  if (action === undefined) {
    if (req.method === "GET") return html(formPage(jobId, job, site, {}, []));
    if (req.method === "POST") return submit(req, site, jobId, job);
    return notFound();
  }
  if (action === "legacy-submit" && req.method === "POST") {
    // The hidden duplicate button posts here.
    await req.form();
    site.recorder.event("greenhouse", jobId, "hidden-submit");
    return html(
      page({
        title: `Thank you for applying - ${COMPANY}`,
        kind: "hidden-submit",
        brand: BRAND,
        body: `<h1>Thank you for applying!</h1><p>Your application has been received.</p>`,
      }),
    );
  }
  if (action === "confirmation" && req.method === "GET") {
    return html(
      page({
        title: `Application received - ${COMPANY}`,
        kind: "success",
        brand: BRAND,
        main: { "data-application-state": "submitted" },
        body: `<h1>Application submitted</h1><p>Your application for ${esc(job.title)} at ${COMPANY} was submitted.</p>`,
      }),
    );
  }
  return notFound();
}

function boardPage(req: Request): Reply {
  const closed = req.url.searchParams.get("error") === "true";
  const jobs = Object.entries(GREENHOUSE_JOBS)
    .filter(([, job]) => job.open)
    .map(([id, job]) => `<li><a href="${base(id)}">${esc(job.title)}</a></li>`)
    .join("");
  return html(
    page({
      title: `Jobs at ${COMPANY}`,
      kind: "board",
      brand: BRAND,
      body: `${closed ? '<div class="error" role="alert">The job you are looking for is no longer open.</div>' : ""}
<h1>Current openings at ${COMPANY}</h1><ul>${jobs}</ul>`,
    }),
  );
}

function formPage(jobId: string, job: Job, site: Site, values: Record<string, string>, problems: string[]): string {
  const controls = FIELDS.map((f) => field(f, values[f.name] ?? "")).join("\n");
  const again = problems.length > 0 ? '<p class="notice">Please attach your files again.</p>' : "";
  return page({
    title: `${job.title} - ${COMPANY}`,
    kind: "application-form",
    brand: BRAND,
    body: `<h1>${esc(job.title)}</h1><p>${COMPANY} · Nuremberg, Germany</p>
${errorBox(problems)}${again}
<form id="application_form" method="post" action="${base(jobId)}" enctype="multipart/form-data">
${controls}
${job.captcha ? fakeCaptcha("recaptcha", site.captchaToken, site.captchaSolved.has(`greenhouse:${jobId}`)) : ""}
<div class="actions">
<button type="submit" formaction="${base(jobId)}/legacy-submit" style="display:none" aria-hidden="true" tabindex="-1">Submit Application</button>
<button type="submit" id="submit_app">Submit Application</button>
</div>
</form>`,
  });
}

async function submit(req: Request, site: Site, jobId: string, job: Job): Promise<Reply> {
  const form = await req.form();
  const fields = fieldsOf(form, ["fake_captcha"]);
  const files = await filesOf(form);
  const problems = missing(FIELDS, fields, files.map((f) => f.field));
  if (job.captcha && !captchaPassed(site, "greenhouse", jobId, form.get("fake_captcha"))) {
    site.recorder.event("greenhouse", jobId, "captcha-missing");
    problems.push("Please complete the CAPTCHA");
  }
  if (problems.length > 0) {
    site.recorder.event("greenhouse", jobId, "invalid", problems.join("; "));
    return html(formPage(jobId, job, site, fields, problems), 422);
  }
  const submission = site.recorder.submit({ flow: "greenhouse", company: COMPANY, job: jobId, fields, files });
  const to = fields["email"];
  if (to !== undefined) {
    site.mailbox.deliver({
      from: `no-reply@us.greenhouse-mail.mock`,
      to,
      subject: `Thank you for applying to ${COMPANY}`,
      text: `Hi ${fields["first_name"] ?? ""},\n\nThank you for your interest in ${COMPANY}. We received your application for ${job.title}.\n`,
    });
  }
  return redirect(`${base(jobId)}/confirmation?application=${submission.id}`);
}
