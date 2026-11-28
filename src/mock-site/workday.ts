// Workday-style flow: applying needs an account, created with an email address and
// verified through a link or a code sent to the test mailbox. The application is a
// series of steps saved per account, so a later sign-in resumes where it stopped. On
// "My Experience" an upload clears the step's filled fields (upload first, then fill).
// The last step is a review page with thank-you wording that submits nothing; success
// is the `/apply/submitted` URL. Job 2002 never reaches review: its questions step
// keeps serving another page, so only a step cap ends it.

import { randomInt, randomUUID } from "node:crypto";

import {
  errorBox,
  esc,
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
import { fieldsOf, filesOf, type UploadedFile } from "./recorder.ts";

export const WORKDAY_TENANT = "mockcorp";
export const WORKDAY_SITE = "External";
export const WORKDAY_SENDER = `no-reply@${WORKDAY_TENANT}.myworkday.mock`;
const COMPANY = "MockCorp";
const BRAND = "#0b5cab";
const COOKIE = "mock_workday";
const ROOT = `/workday/${WORKDAY_TENANT}/${WORKDAY_SITE}`;

type Step = "my-information" | "my-experience" | "application-questions" | "voluntary-disclosures" | "review";

interface Job {
  title: string;
  steps: Step[];
  /** The questions step serves a new page after every answer and never finishes. */
  endless: boolean;
}

export const WORKDAY_JOBS: Record<string, Job> = {
  "2001": {
    title: "Working Student AI Engineering",
    steps: ["my-information", "my-experience", "application-questions", "voluntary-disclosures", "review"],
    endless: false,
  },
  "2002": {
    title: "Intern Computer Vision",
    steps: ["my-information", "application-questions", "review"],
    endless: true,
  },
};

const STEP_TITLES: Record<Step, string> = {
  "my-information": "My Information",
  "my-experience": "My Experience",
  "application-questions": "Application Questions",
  "voluntary-disclosures": "Voluntary Disclosures",
  review: "Review",
};

const STEP_FIELDS: Record<Exclude<Step, "review">, FieldSpec[]> = {
  "my-information": [
    { name: "first_name", label: "Given Name(s)", required: true },
    { name: "last_name", label: "Family Name", required: true },
    { name: "email", label: "Email Address", type: "email", required: true },
    { name: "phone", label: "Phone Number", type: "tel", required: true },
    { name: "country", label: "Country", type: "select", required: true, options: ["Germany", "Austria", "Switzerland", "Other"] },
    { name: "city", label: "City", required: true },
  ],
  "my-experience": [
    { name: "resume", label: "Resume/CV", type: "file", required: true, accept: ".pdf,.docx" },
    { name: "cover_letter", label: "Cover Letter", type: "file", accept: ".pdf,.docx" },
    { name: "school", label: "School or University", required: true },
    { name: "degree", label: "Degree", required: true },
    { name: "linkedin", label: "LinkedIn profile URL" },
  ],
  "application-questions": [
    { name: "work_authorization", label: "Are you legally authorized to work in Germany?", type: "select", required: true, options: ["Yes", "No"] },
    { name: "relocation", label: "Are you willing to relocate to Munich?", type: "select", required: true, options: ["Yes", "No"] },
    { name: "salary_expectation", label: "What is your expected hourly rate (EUR)?", required: true },
    { name: "robot_words", label: "Describe your favourite robot in exactly three words.", required: true },
  ],
  "voluntary-disclosures": [
    { name: "gender", label: "Gender", type: "select", options: ["Female", "Male", "Diverse", "I do not wish to answer"] },
    { name: "terms", label: "I consent to the processing of my personal data for this application (privacy notice)", type: "checkbox", required: true },
  ],
};

const ENDLESS_QUESTION: FieldSpec = { name: "answer", label: "", required: true };

interface Account {
  email: string;
  password: string;
  verified: boolean;
  token: string;
  code: string;
}

interface Progress {
  values: Partial<Record<Step, Record<string, string>>>;
  done: Set<Step>;
  files: UploadedFile[];
  /** Answered pages of an endless questions step. */
  pages: number;
  submission?: string;
}

/** A Workday account as the inspection API shows it: no password, token or code. */
export interface AccountView {
  system: "workday";
  email: string;
  verified: boolean;
}

export function accountViews(state: WorkdayState): AccountView[] {
  return [...state.accounts.values()].map((a) => ({ system: "workday", email: a.email, verified: a.verified }));
}

/** Accounts, sign-ins and saved applications of the Workday flow. */
export class WorkdayState {
  readonly accounts = new Map<string, Account>();
  readonly sessions = new Map<string, string>();
  readonly progress = new Map<string, Progress>();

  clear(): void {
    this.accounts.clear();
    this.sessions.clear();
    this.progress.clear();
  }
}

export async function workday(req: Request, site: Site, state: WorkdayState, rest: string[]): Promise<Reply> {
  const [tenant, siteName, section, jobId, action, step, ...extra] = rest;
  if (tenant !== WORKDAY_TENANT) return notFound();
  if (siteName === "verify" && req.method === "GET") return verifyLink(req, state);
  if (siteName !== WORKDAY_SITE) return notFound();
  if (section === undefined) return req.method === "GET" ? listPage() : notFound();

  if (section === "account" && req.method === "POST" && jobId !== undefined && action === undefined) {
    if (jobId === "create") return createAccount(req, site, state);
    if (jobId === "verify") return verifyCode(req, state);
    if (jobId === "signin") return signIn(req, state);
    if (jobId === "signout") return signOut(req, state);
    return notFound();
  }

  if (section !== "job" || jobId === undefined || extra.length > 0) return notFound();
  const job = WORKDAY_JOBS[jobId];
  if (job === undefined) return notFound();
  if (action === undefined) return req.method === "GET" ? jobPage(jobId, job) : notFound();
  if (action !== "apply") return notFound();

  const email = signedIn(req, state);
  if (email === undefined) {
    if (step !== undefined) return redirect(`${ROOT}/job/${jobId}/apply`);
    return req.method === "GET" ? html(signInPage(`${ROOT}/job/${jobId}/apply`, [])) : notFound();
  }
  const progress = progressFor(state, email, jobId);

  if (step === undefined) {
    if (req.method !== "GET") return notFound();
    return redirect(stepUrl(jobId, progress.submission !== undefined ? "submitted" : firstOpen(job, progress)));
  }
  if (step === "submitted") {
    if (req.method !== "GET") return notFound();
    if (progress.submission === undefined) return redirect(stepUrl(jobId, firstOpen(job, progress)));
    return html(successPage(job, progress.submission));
  }
  if (!(job.steps as string[]).includes(step)) return notFound();
  const current = step as Step;

  if (progress.submission !== undefined) {
    if (req.method === "POST") {
      await req.form();
      site.recorder.event("workday", jobId, "already-applied");
      return html(
        page({
          title: `Already applied - ${COMPANY}`,
          kind: "already-applied",
          brand: BRAND,
          body: `<h1>You have already applied for this job</h1><p><a href="${stepUrl(jobId, "submitted")}">View your application</a></p>`,
        }),
        409,
      );
    }
    return redirect(stepUrl(jobId, "submitted"));
  }
  const open = firstOpen(job, progress);
  if (job.steps.indexOf(current) > job.steps.indexOf(open)) return redirect(stepUrl(jobId, open));

  if (req.method === "GET") return html(stepPage(jobId, job, current, progress, [], ""));
  if (req.method !== "POST") return notFound();
  if (current === "review") return submit(req, site, jobId, job, email, progress);
  if (current === "application-questions" && job.endless) return endlessQuestion(req, site, jobId, job, progress);

  const form = await req.form();
  const specs = STEP_FIELDS[current];
  const values = fieldsOf(form, ["action"]);

  if (current === "my-experience") {
    const uploads = await filesOf(form);
    if (uploads.length > 0) {
      // Like Workday's resume parsing: an upload clears what was filled on this step.
      for (const upload of uploads) {
        progress.files = progress.files.filter((f) => f.field !== upload.field);
        progress.files.push(upload);
      }
      delete progress.values[current];
      progress.done.delete(current);
      site.recorder.event("workday", jobId, "fields-reset-by-upload", uploads.map((u) => u.field).join(","));
      // Text the same request carried was filled before the upload and is lost with it:
      // the step was filled first, against the runbook's upload order.
      const lost = specs.filter((s) => s.type !== "file" && (values[s.name] ?? "").trim() !== "").map((s) => s.name);
      if (lost.length > 0) site.recorder.event("workday", jobId, "filled-fields-lost", lost.join(","));
      return html(
        stepPage(jobId, job, current, progress, [], "Your documents were uploaded. The fields on this step were reset; please fill them in again."),
      );
    }
  }

  const problems = missing(specs, values, progress.files.map((f) => f.field));
  if (problems.length > 0) {
    progress.values[current] = values;
    site.recorder.event("workday", jobId, "invalid", `${current}: ${problems.join("; ")}`);
    return html(stepPage(jobId, job, current, progress, problems, ""), 422);
  }
  progress.values[current] = values;
  progress.done.add(current);
  site.recorder.event("workday", jobId, "step", current);
  return redirect(stepUrl(jobId, firstOpen(job, progress)));
}

function stepUrl(jobId: string, step: Step | "submitted"): string {
  return `${ROOT}/job/${jobId}/apply/${step}`;
}

function firstOpen(job: Job, progress: Progress): Step {
  return job.steps.find((s) => s !== "review" && !progress.done.has(s)) ?? "review";
}

function progressFor(state: WorkdayState, email: string, jobId: string): Progress {
  const key = `${email}|${jobId}`;
  let progress = state.progress.get(key);
  if (progress === undefined) {
    progress = { values: {}, done: new Set(), files: [], pages: 0 };
    state.progress.set(key, progress);
  }
  return progress;
}

function signedIn(req: Request, state: WorkdayState): string | undefined {
  const sid = req.cookie(COOKIE);
  return sid === undefined ? undefined : state.sessions.get(sid);
}

function safeReturn(value: unknown): string {
  return typeof value === "string" && value.startsWith(`${ROOT}/job/`) ? value : ROOT;
}

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
}

async function createAccount(req: Request, site: Site, state: WorkdayState): Promise<Reply> {
  const form = await req.form();
  const email = text(form, "email").toLowerCase();
  const password = text(form, "password");
  const returnTo = safeReturn(form.get("return_to"));
  const problems: string[] = [];
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) problems.push("Enter a valid email address");
  if (password.length < 8) problems.push("Password must have at least 8 characters");
  if (password !== text(form, "verify_password")) problems.push("Passwords do not match");
  if (state.accounts.has(email)) problems.push("An account with this email already exists; sign in instead");
  if (problems.length > 0) return html(signInPage(returnTo, problems), 422);

  const account: Account = {
    email,
    password,
    verified: false,
    token: randomUUID(),
    code: String(randomInt(0, 1_000_000)).padStart(6, "0"),
  };
  state.accounts.set(email, account);
  const link = `${req.origin}/workday/${WORKDAY_TENANT}/verify?token=${account.token}&return_to=${encodeURIComponent(returnTo)}`;
  site.mailbox.deliver({
    from: WORKDAY_SENDER,
    to: email,
    subject: `${COMPANY} Careers: verify your email address`,
    text: `Welcome to ${COMPANY} Careers.\n\nVerify your email address by opening this link:\n${link}\n\nOr enter this verification code: ${account.code}\n`,
  });
  return html(verifyPage(email, returnTo, []));
}

function verifyPage(email: string, returnTo: string, problems: string[]): string {
  return page({
    title: `Verify your email - ${COMPANY}`,
    kind: "verify-email",
    brand: BRAND,
    body: `<h1>Verify your email address</h1>
<p class="notice">We sent a verification link and code to ${esc(email)}. Open the link, or enter the code below.</p>
${errorBox(problems)}
<form method="post" action="${ROOT}/account/verify">
<input type="hidden" name="email" value="${esc(email)}"><input type="hidden" name="return_to" value="${esc(returnTo)}">
${field({ name: "code", label: "Verification code", required: true })}
<button type="submit">Verify</button>
</form>`,
  });
}

function verifiedPage(returnTo: string): Reply {
  return html(
    page({
      title: `Email verified - ${COMPANY}`,
      kind: "email-verified",
      brand: BRAND,
      body: `<h1>Your email address is verified</h1><p><a href="${esc(returnTo)}">Sign in to continue your application</a></p>`,
    }),
  );
}

async function verifyCode(req: Request, state: WorkdayState): Promise<Reply> {
  const form = await req.form();
  const email = text(form, "email").toLowerCase();
  const returnTo = safeReturn(form.get("return_to"));
  const account = state.accounts.get(email);
  if (account === undefined || account.code !== text(form, "code")) {
    return html(verifyPage(email, returnTo, ["The verification code is not valid"]), 422);
  }
  account.verified = true;
  return verifiedPage(returnTo);
}

function verifyLink(req: Request, state: WorkdayState): Reply {
  const token = req.url.searchParams.get("token");
  const account = [...state.accounts.values()].find((a) => a.token === token);
  if (account === undefined) {
    return html(page({ title: "Link not valid", kind: "verify-failed", brand: BRAND, body: "<h1>This verification link is not valid</h1>" }), 404);
  }
  account.verified = true;
  return verifiedPage(safeReturn(req.url.searchParams.get("return_to")));
}

async function signIn(req: Request, state: WorkdayState): Promise<Reply> {
  const form = await req.form();
  const email = text(form, "email").toLowerCase();
  const returnTo = safeReturn(form.get("return_to"));
  const account = state.accounts.get(email);
  if (account === undefined || account.password !== text(form, "password")) {
    return html(signInPage(returnTo, ["Wrong email address or password"]), 401);
  }
  if (!account.verified) {
    return html(signInPage(returnTo, ["Verify your email address before you sign in"]), 403);
  }
  const sid = randomUUID();
  state.sessions.set(sid, email);
  return redirect(returnTo, 303, { "set-cookie": `${COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Lax` });
}

async function signOut(req: Request, state: WorkdayState): Promise<Reply> {
  await req.form();
  const sid = req.cookie(COOKIE);
  if (sid !== undefined) state.sessions.delete(sid);
  return redirect(ROOT, 303, { "set-cookie": `${COOKIE}=; Path=/; Max-Age=0` });
}

function listPage(): Reply {
  const jobs = Object.entries(WORKDAY_JOBS)
    .map(([id, job]) => `<li><a href="${ROOT}/job/${id}">${esc(job.title)}</a></li>`)
    .join("");
  return html(page({ title: `${COMPANY} Careers`, kind: "board", brand: BRAND, body: `<h1>${COMPANY} Careers</h1><ul>${jobs}</ul>` }));
}

function jobPage(jobId: string, job: Job): Reply {
  return html(
    page({
      title: `${job.title} - ${COMPANY}`,
      kind: "job",
      brand: BRAND,
      body: `<h1>${esc(job.title)}</h1><p>${COMPANY} · Nuremberg, Germany</p><p><a href="${ROOT}/job/${jobId}/apply">Apply</a></p>`,
    }),
  );
}

function signInPage(returnTo: string, problems: string[]): string {
  const hidden = `<input type="hidden" name="return_to" value="${esc(returnTo)}">`;
  return page({
    title: `Sign in - ${COMPANY}`,
    kind: "sign-in",
    brand: BRAND,
    body: `<h1>Sign in to apply</h1>
${errorBox(problems)}
<form id="sign_in" method="post" action="${ROOT}/account/signin">${hidden}
${field({ name: "email", label: "Email Address", type: "email", required: true })}
${field({ name: "password", label: "Password", type: "password", required: true })}
<button type="submit">Sign In</button>
</form>
<h2>New here? Create an account</h2>
<form id="create_account" method="post" action="${ROOT}/account/create">${hidden}
${field({ name: "email", label: "Email Address", type: "email", required: true })}
${field({ name: "password", label: "Password (at least 8 characters)", type: "password", required: true })}
${field({ name: "verify_password", label: "Verify New Password", type: "password", required: true })}
<button type="submit">Create Account</button>
</form>`,
  });
}

function progressBar(job: Job, current: Step): string {
  const index = job.steps.indexOf(current) + 1;
  return `<p data-step="${current}" aria-label="progress">Step ${index} of ${job.steps.length}: ${STEP_TITLES[current]}</p>`;
}

function stepPage(jobId: string, job: Job, step: Step, progress: Progress, problems: string[], notice: string): string {
  const url = stepUrl(jobId, step);
  let body: string;
  if (step === "review") {
    body = reviewBody(job, progress, url);
  } else if (step === "application-questions" && job.endless) {
    const n = progress.pages + 1;
    body = `<form method="post" action="${url}">
${field({ ...ENDLESS_QUESTION, label: `Additional question ${n}: please tell us more about your motivation (${n}).` })}
<button type="submit">Save and Continue</button></form>`;
  } else {
    const values = progress.values[step] ?? {};
    const uploaded = progress.files.map((f) => f.field);
    const controls = STEP_FIELDS[step]
      .map((spec) => (spec.type === "file" && uploaded.includes(spec.name) ? { ...spec, required: false } : spec))
      .map((spec) => field(spec, values[spec.name] ?? ""))
      .join("\n");
    const files =
      step === "my-experience" && progress.files.length > 0
        ? `<p>Uploaded: ${progress.files.map((f) => `<span data-uploaded="${esc(f.field)}">${esc(f.filename)}</span>`).join(", ")}</p>`
        : "";
    const uploadButton =
      step === "my-experience"
        ? '<button type="submit" name="action" value="upload" class="secondary" formnovalidate>Upload</button> '
        : "";
    const hint =
      step === "my-experience" ? '<p class="notice">Uploading a document resets the other fields on this step.</p>' : "";
    body = `${hint}${files}<form method="post" action="${url}" enctype="multipart/form-data">
${controls}
<div>${uploadButton}<button type="submit" name="action" value="next">Save and Continue</button></div></form>`;
  }
  return page({
    title: `${STEP_TITLES[step]} - ${job.title} - ${COMPANY}`,
    kind: step === "review" ? "review" : "application-step",
    brand: BRAND,
    main: { "data-application-state": "in-progress" },
    body: `<h1>${esc(job.title)}</h1>${progressBar(job, step)}
${notice === "" ? "" : `<p class="notice" role="status">${esc(notice)}</p>`}
${errorBox(problems)}
${body}`,
  });
}

function reviewBody(job: Job, progress: Progress, url: string): string {
  const rows = job.steps
    .filter((s): s is Exclude<Step, "review"> => s !== "review")
    .flatMap((s) =>
      Object.entries(progress.values[s] ?? {}).map(
        ([name, value]) => `<tr><th>${esc(STEP_TITLES[s])}: ${esc(name)}</th><td>${esc(value)}</td></tr>`,
      ),
    )
    .join("");
  const files = progress.files.map((f) => `<tr><th>${esc(f.field)}</th><td>${esc(f.filename)}</td></tr>`).join("");
  return `<h2>Thank you! Your application is almost complete.</h2>
<p>Please review your application. It is not submitted until you select Submit.</p>
<table>${rows}${files}</table>
<form method="post" action="${url}"><button type="submit">Submit</button></form>`;
}

function successPage(job: Job, submission: string): string {
  return page({
    title: `Application submitted - ${COMPANY}`,
    kind: "success",
    brand: BRAND,
    main: { "data-application-state": "submitted", "data-application-id": submission },
    body: `<h1>Application Submitted</h1><p>You applied for ${esc(job.title)}.</p>`,
  });
}

async function endlessQuestion(req: Request, site: Site, jobId: string, job: Job, progress: Progress): Promise<Reply> {
  const form = await req.form();
  if (text(form, "answer") === "") {
    site.recorder.event("workday", jobId, "invalid", "application-questions: answer");
    return html(stepPage(jobId, job, "application-questions", progress, ["Please answer the question"], ""), 422);
  }
  progress.pages += 1;
  site.recorder.event("workday", jobId, "step", `application-questions page ${progress.pages}`);
  return redirect(stepUrl(jobId, "application-questions"));
}

async function submit(req: Request, site: Site, jobId: string, job: Job, email: string, progress: Progress): Promise<Reply> {
  await req.form();
  const fields: Record<string, string> = {};
  for (const step of job.steps) Object.assign(fields, progress.values[step] ?? {});
  delete fields["action"];
  const submission = site.recorder.submit({
    flow: "workday",
    company: COMPANY,
    job: jobId,
    account: email,
    fields,
    files: progress.files,
  });
  progress.submission = submission.id;
  site.mailbox.deliver({
    from: WORKDAY_SENDER,
    to: email,
    subject: `${COMPANY}: we received your application`,
    text: `Thank you for applying for ${job.title}. You can follow your application in your candidate home.\n`,
  });
  return redirect(stepUrl(jobId, "submitted"));
}
