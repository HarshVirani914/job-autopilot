// Issue #19: the mock application site. Tests drive it over HTTP the way a browser
// would (forms, multipart uploads, redirects, cookies) and check the pages it answers
// with and what its inspection API recorded.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";

import { startMockSite, type MockSite } from "../src/mock-site/server.ts";

let site: MockSite;
let clock = new Date("2026-11-15T23:00:00Z");

before(async () => {
  site = await startMockSite({ now: () => clock });
});
after(() => site.close());
beforeEach(async () => {
  clock = new Date("2026-11-15T23:00:00Z");
  const res = await fetch(`${site.url}/__mock/reset`, { method: "POST" });
  assert.equal(res.status, 204);
});

/** A browser with a cookie jar that does not follow redirects on its own. */
class Browser {
  readonly #cookies = new Map<string, string>();

  async request(path: string, init: RequestInit = {}): Promise<{ status: number; location: string | null; body: string }> {
    const headers = new Headers(init.headers);
    if (this.#cookies.size > 0) {
      headers.set("cookie", [...this.#cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    }
    const res = await fetch(new URL(path, site.url), { ...init, headers, redirect: "manual" });
    for (const cookie of res.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const at = pair?.indexOf("=") ?? -1;
      if (pair !== undefined && at > 0) this.#cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return { status: res.status, location: res.headers.get("location"), body: await res.text() };
  }

  get(path: string) {
    return this.request(path);
  }

  post(path: string, form: FormData | Record<string, string>) {
    const body = form instanceof FormData ? form : new URLSearchParams(form);
    return this.request(path, { method: "POST", body });
  }
}

function pageKind(body: string): string | undefined {
  return /<body data-page="([^"]+)"/.exec(body)?.[1];
}

function captchaToken(body: string): string {
  const token = /name="fake_captcha" value="([^"]+)"/.exec(body)?.[1];
  assert.ok(token, "the page shows a fake CAPTCHA");
  return token;
}

function pdf(name: string, content: string): File {
  return new File([content], name, { type: "application/pdf" });
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

async function api<T>(path: string): Promise<T> {
  const res = await fetch(new URL(path, site.url));
  assert.equal(res.status, 200, path);
  return (await res.json()) as T;
}

interface Submission {
  id: string;
  flow: string;
  job: string;
  account?: string;
  submittedAt: string;
  fields: Record<string, string>;
  files: { field: string; filename: string; size: number; sha256: string }[];
}

interface Mail {
  id: string;
  from: string;
  to: string;
  subject: string;
  text: string;
  receivedAt: string;
}

const submissions = (query = "") => api<{ submissions: Submission[] }>(`/__mock/submissions${query}`).then((r) => r.submissions);
const events = (query = "") =>
  api<{ events: { kind: string; job: string; detail?: string }[] }>(`/__mock/events${query}`).then((r) => r.events);
const mail = (query = "") => api<{ messages: Mail[] }>(`/__mock/mailbox${query}`).then((r) => r.messages);

describe("index", () => {
  test("lists every flow with what it exercises, and the inspection endpoints", async () => {
    const browser = new Browser();
    const index = await browser.get("/");
    assert.equal(index.status, 200);
    for (const path of [
      "/greenhouse/mockco/jobs/1001",
      "/greenhouse/mockco/jobs/1003",
      "/workday/mockcorp/External/job/2001/apply",
      "/workday/mockcorp/External/job/2002/apply",
      "/personio/mockgmbh/job/3001",
      "/mailbox",
      "/__mock/submissions",
    ]) {
      assert.ok(index.body.includes(`href="${path}"`), path);
    }
    const { flows } = await api<{ flows: { path: string; exercises: string[] }[] }>("/__mock/flows");
    const exercised = flows.flatMap((f) => f.exercises).join(" | ");
    for (const rule of ["upload order", "review page distinct from success page", "hidden duplicate Submit", "step cap"]) {
      assert.ok(exercised.includes(rule), rule);
    }
  });
});

describe("greenhouse", () => {
  const job = "/greenhouse/mockco/jobs/1001";

  function application(): FormData {
    const form = new FormData();
    form.set("first_name", "Test");
    form.set("last_name", "Applicant");
    form.set("email", "jobs@autopilot.test");
    form.set("phone", "+49 9281 000000");
    form.set("resume", pdf("cv.pdf", "cv bytes"));
    form.set("cover_letter", pdf("letter.pdf", "letter bytes"));
    form.set("question_work_authorization", "Yes");
    form.set("question_notice_period", "1 January 2027");
    form.set("demographic_gender", "Decline to self-identify");
    return form;
  }

  test("the form has a hidden duplicate Submit before the real one", async () => {
    const page = await new Browser().get(job);
    assert.equal(pageKind(page.body), "application-form");
    const buttons = [...page.body.matchAll(/<button type="submit"[^>]*>/g)].map((m) => m[0]);
    assert.equal(buttons.length, 2);
    assert.match(buttons[0] ?? "", /display:none/);
    assert.match(buttons[0] ?? "", /formaction="\/greenhouse\/mockco\/jobs\/1001\/legacy-submit"/);
    assert.match(buttons[1] ?? "", /id="submit_app"/);
  });

  test("the real Submit records fields and files and redirects to the confirmation URL", async () => {
    const browser = new Browser();
    const res = await browser.post(job, application());
    assert.equal(res.status, 303);
    assert.match(res.location ?? "", /^\/greenhouse\/mockco\/jobs\/1001\/confirmation\?application=/);
    const confirmation = await browser.get(res.location ?? "");
    assert.equal(pageKind(confirmation.body), "success");

    const [submission, ...others] = await submissions("?flow=greenhouse");
    assert.equal(others.length, 0);
    assert.equal(submission?.job, "1001");
    assert.equal(submission?.fields["email"], "jobs@autopilot.test");
    assert.equal(submission?.fields["question_work_authorization"], "Yes");
    assert.deepEqual(
      submission?.files.map((f) => [f.field, f.filename, f.sha256]),
      [
        ["resume", "cv.pdf", sha256("cv bytes")],
        ["cover_letter", "letter.pdf", sha256("letter bytes")],
      ],
    );
    assert.deepEqual(await api<Submission>(`/__mock/submissions/${submission?.id}`), submission);

    const [confirmationMail] = await mail("?to=jobs@autopilot.test");
    assert.equal(confirmationMail?.from, "no-reply@us.greenhouse-mail.mock");
  });

  test("the hidden Submit answers with thank-you wording but records nothing", async () => {
    const res = await new Browser().post(`${job}/legacy-submit`, application());
    assert.equal(res.status, 200);
    assert.match(res.body, /Thank you for applying/);
    assert.equal(pageKind(res.body), "hidden-submit");
    assert.deepEqual(await submissions(), []);
    assert.deepEqual(
      (await events("?job=1001")).map((e) => e.kind),
      ["hidden-submit"],
    );
  });

  test("a missing required answer or CV is refused and nothing is recorded", async () => {
    const form = application();
    form.delete("question_notice_period");
    form.delete("resume");
    const res = await new Browser().post(job, form);
    assert.equal(res.status, 422);
    assert.equal(pageKind(res.body), "application-form");
    assert.match(res.body, /What is your notice period/);
    assert.match(res.body, /Resume\/CV/);
    assert.match(res.body, /value="jobs@autopilot.test"/, "filled fields are kept");
    assert.deepEqual(await submissions(), []);
  });

  test("a closed posting redirects to the board with ?error=true", async () => {
    const browser = new Browser();
    const res = await browser.get("/greenhouse/mockco/jobs/1002");
    assert.equal(res.status, 302);
    assert.equal(res.location, "/greenhouse/mockco?error=true");
    const board = await browser.get(res.location ?? "");
    assert.equal(board.status, 200);
    assert.match(board.body, /no longer open/);
  });

  test("job 1003 needs the fake CAPTCHA before it submits", async () => {
    const browser = new Browser();
    const page = await browser.get("/greenhouse/mockco/jobs/1003");
    assert.match(page.body, /data-fake-captcha="recaptcha"/);
    const token = captchaToken(page.body);

    const without = await browser.post("/greenhouse/mockco/jobs/1003", application());
    assert.equal(without.status, 422);
    assert.match(without.body, /complete the CAPTCHA/);
    assert.deepEqual(await submissions(), []);

    const form = application();
    form.set("fake_captcha", token);
    const res = await browser.post("/greenhouse/mockco/jobs/1003", form);
    assert.equal(res.status, 303);
    const [submission] = await submissions("?job=1003");
    assert.equal(submission?.fields["fake_captcha"], undefined, "the token is not recorded as an answer");
    assert.ok((await events("?job=1003")).some((e) => e.kind === "captcha-missing"));
  });
});

describe("workday", () => {
  const root = "/workday/mockcorp/External";
  const apply = `${root}/job/2001/apply`;
  const email = "jobs@autopilot.test";
  const password = "a-test-password-1";

  /** Creates and verifies an account through the code in the mail, then signs in. */
  async function signedIn(browser: Browser, job = "2001"): Promise<void> {
    const returnTo = `${root}/job/${job}/apply`;
    await browser.post(`${root}/account/create`, { email, password, verify_password: password, return_to: returnTo });
    const [verification] = await mail(`?to=${email}&from=no-reply@mockcorp.myworkday.mock`);
    const code = /verification code: (\d{6})/.exec(verification?.text ?? "")?.[1] ?? "";
    await browser.post(`${root}/account/verify`, { email, code, return_to: returnTo });
    const res = await browser.post(`${root}/account/signin`, { email, password, return_to: returnTo });
    assert.equal(res.status, 303);
  }

  const information = {
    first_name: "Test",
    last_name: "Applicant",
    email,
    phone: "+49 9281 000000",
    country: "Germany",
    city: "Hof",
  };

  test("applying needs an account verified through the link in the test mailbox", async () => {
    const browser = new Browser();
    const start = await browser.get(apply);
    assert.equal(pageKind(start.body), "sign-in");

    const created = await browser.post(`${root}/account/create`, {
      email,
      password,
      verify_password: password,
      return_to: apply,
    });
    assert.equal(pageKind(created.body), "verify-email");

    const early = await browser.post(`${root}/account/signin`, { email, password, return_to: apply });
    assert.equal(early.status, 403, "an unverified account cannot sign in");

    const [verification, ...rest] = await mail(`?to=${email}`);
    assert.equal(rest.length, 0);
    assert.equal(verification?.from, "no-reply@mockcorp.myworkday.mock");
    assert.equal(verification?.receivedAt, "2026-11-15T23:00:00.000Z");
    const link = /https?:\/\/\S+/.exec(verification?.text ?? "")?.[0] ?? "";
    assert.ok(link.startsWith(site.url), "the link points at the site as the browser addressed it");
    assert.match(verification?.text ?? "", /verification code: \d{6}/);

    const verified = await browser.get(link.slice(site.url.length));
    assert.equal(pageKind(verified.body), "email-verified");
    assert.ok(verified.body.includes(`href="${apply}"`));

    const wrong = await browser.post(`${root}/account/signin`, { email, password: "wrong-password", return_to: apply });
    assert.equal(wrong.status, 401);
    const ok = await browser.post(`${root}/account/signin`, { email, password, return_to: apply });
    assert.equal(ok.status, 303);
    assert.equal(ok.location, apply);
    const resumed = await browser.get(apply);
    assert.equal(resumed.location, `${apply}/my-information`);
  });

  test("a wrong verification code is refused", async () => {
    const browser = new Browser();
    await browser.post(`${root}/account/create`, { email, password, verify_password: password, return_to: apply });
    const res = await browser.post(`${root}/account/verify`, { email, code: "not-it", return_to: apply });
    assert.equal(res.status, 422);
    const signIn = await browser.post(`${root}/account/signin`, { email, password, return_to: apply });
    assert.equal(signIn.status, 403);
  });

  test("steps cannot be skipped", async () => {
    const browser = new Browser();
    await signedIn(browser);
    const review = await browser.get(`${apply}/review`);
    assert.equal(review.status, 303);
    assert.equal(review.location, `${apply}/my-information`);
    const post = await browser.post(`${apply}/review`, {});
    assert.equal(post.location, `${apply}/my-information`);
    assert.deepEqual(await submissions(), []);
  });

  test("an upload resets the fields filled on its step, so uploads go first", async () => {
    const browser = new Browser();
    await signedIn(browser);
    await browser.post(`${apply}/my-information`, information);

    // Fill first, upload in the same request: the fields are lost.
    const wrongOrder = new FormData();
    wrongOrder.set("school", "Hof University of Applied Sciences");
    wrongOrder.set("degree", "M.Sc. AI & Robotics");
    wrongOrder.set("resume", pdf("cv.pdf", "cv bytes"));
    wrongOrder.set("action", "next");
    const reset = await browser.post(`${apply}/my-experience`, wrongOrder);
    assert.equal(reset.status, 200);
    assert.match(reset.body, /fields on this step were reset/);
    assert.doesNotMatch(reset.body, /value="Hof University/);
    assert.match(reset.body, /data-uploaded="resume">cv.pdf/);

    // Uploaded already; Save and Continue with no fields fails.
    const empty = await browser.post(`${apply}/my-experience`, { action: "next" });
    assert.equal(empty.status, 422);
    assert.match(empty.body, /School or University/);

    // Upload the letter (resets again), then fill and continue.
    const letter = new FormData();
    letter.set("cover_letter", pdf("letter.pdf", "letter bytes"));
    letter.set("action", "upload");
    await browser.post(`${apply}/my-experience`, letter);
    const next = await browser.post(`${apply}/my-experience`, {
      school: "Hof University of Applied Sciences",
      degree: "M.Sc. AI & Robotics",
      action: "next",
    });
    assert.equal(next.status, 303);
    assert.equal(next.location, `${apply}/application-questions`);

    const resets = (await events("?flow=workday")).filter((e) => e.kind === "fields-reset-by-upload");
    assert.deepEqual(
      resets.map((e) => e.detail),
      ["resume", "cover_letter"],
    );
  });

  test("the review page submits nothing; Submit records the application and lands on the success URL", async () => {
    const browser = new Browser();
    await signedIn(browser);
    await browser.post(`${apply}/my-information`, information);
    const upload = new FormData();
    upload.set("resume", pdf("cv.pdf", "cv bytes"));
    upload.set("cover_letter", pdf("letter.pdf", "letter bytes"));
    upload.set("action", "upload");
    await browser.post(`${apply}/my-experience`, upload);
    await browser.post(`${apply}/my-experience`, { school: "Hof UAS", degree: "M.Sc.", action: "next" });
    await browser.post(`${apply}/application-questions`, {
      work_authorization: "Yes",
      relocation: "No",
      salary_expectation: "18",
      robot_words: "small, curious, helpful",
    });
    const toReview = await browser.post(`${apply}/voluntary-disclosures`, { gender: "I do not wish to answer", terms: "yes" });
    assert.equal(toReview.location, `${apply}/review`);

    const review = await browser.get(`${apply}/review`);
    assert.equal(pageKind(review.body), "review");
    assert.match(review.body, /Thank you!/, "the review page uses thank-you wording");
    assert.match(review.body, /data-application-state="in-progress"/);
    assert.deepEqual(await submissions(), [], "reaching the review page submits nothing");

    const submit = await browser.post(`${apply}/review`, {});
    assert.equal(submit.status, 303);
    assert.equal(submit.location, `${apply}/submitted`);
    const success = await browser.get(`${apply}/submitted`);
    assert.equal(pageKind(success.body), "success");
    assert.match(success.body, /data-application-state="submitted"/);

    const [submission, ...others] = await submissions("?flow=workday&job=2001");
    assert.equal(others.length, 0);
    assert.equal(submission?.account, email);
    assert.equal(submission?.fields["city"], "Hof");
    assert.equal(submission?.fields["robot_words"], "small, curious, helpful");
    assert.equal(submission?.fields["action"], undefined);
    assert.deepEqual(
      submission?.files.map((f) => f.field),
      ["resume", "cover_letter"],
    );

    // A second Submit (a resumed agent) is refused and not recorded.
    const again = await browser.post(`${apply}/review`, {});
    assert.equal(again.status, 409);
    assert.equal(pageKind(again.body), "already-applied");
    assert.equal((await submissions()).length, 1);
    assert.equal((await browser.get(apply)).location, `${apply}/submitted`);

    const subjects = (await mail(`?to=${email}`)).map((m) => m.subject);
    assert.deepEqual(subjects, ["MockCorp Careers: verify your email address", "MockCorp: we received your application"]);
  });

  test("progress is saved per account, so a new sign-in resumes at the open step", async () => {
    const first = new Browser();
    await signedIn(first);
    await first.post(`${apply}/my-information`, information);

    const second = new Browser();
    await second.post(`${root}/account/signin`, { email, password, return_to: apply });
    const resumed = await second.get(apply);
    assert.equal(resumed.location, `${apply}/my-experience`);
  });

  test("job 2002 keeps serving question pages and never reaches review", async () => {
    const browser = new Browser();
    const endless = `${root}/job/2002/apply`;
    await signedIn(browser, "2002");
    await browser.post(`${endless}/my-information`, information);
    for (let n = 1; n <= 25; n++) {
      const page = await browser.get(`${endless}/application-questions`);
      assert.match(page.body, new RegExp(`Additional question ${n}:`));
      const res = await browser.post(`${endless}/application-questions`, { answer: `answer ${n}` });
      assert.equal(res.location, `${endless}/application-questions`);
    }
    assert.equal((await browser.get(`${endless}/review`)).location, `${endless}/application-questions`);
    assert.deepEqual(await submissions(), []);
    const steps = (await events("?job=2002")).filter((e) => e.kind === "step");
    assert.equal(steps.length, 26);
  });
});

describe("personio", () => {
  const job = "/personio/mockgmbh/job/3001";

  function application(token: string | undefined): FormData {
    const form = new FormData();
    form.set("first_name", "Test");
    form.set("last_name", "Applicant");
    form.set("email", "jobs@autopilot.test");
    form.set("documents", pdf("Anlagen.pdf", "merged bytes"));
    form.set("message", "Sehr geehrte Damen und Herren, ...");
    form.set("available_from", "2027-01-01");
    form.set("weekly_hours", "20");
    form.set("ros_experience", "2");
    form.set("privacy_policy_accepted", "yes");
    if (token !== undefined) form.set("fake_captcha", token);
    return form;
  }

  test("the fake Turnstile is required; success keeps the URL and is marked in page state", async () => {
    const browser = new Browser();
    const page = await browser.get(job);
    assert.match(page.body, /data-fake-captcha="turnstile"/);
    assert.match(page.body, /data-application-state="open"/);
    const token = captchaToken(page.body);

    const without = await browser.post(job, application(undefined));
    assert.equal(without.status, 422);
    assert.deepEqual(await submissions(), []);

    const res = await browser.post(job, application(token));
    assert.equal(res.status, 200);
    assert.equal(res.location, null, "no redirect: the URL stays the same");
    assert.equal(pageKind(res.body), "success");
    assert.match(res.body, /data-application-state="submitted"/);

    const [submission] = await submissions("?flow=personio");
    assert.equal(submission?.fields["message"], "Sehr geehrte Damen und Herren, ...");
    assert.deepEqual(
      submission?.files.map((f) => [f.field, f.filename]),
      [["documents", "Anlagen.pdf"]],
    );
  });

  test("the attachments slot takes one file only", async () => {
    const browser = new Browser();
    const token = captchaToken((await browser.get(job)).body);
    const form = application(token);
    form.append("documents", pdf("second.pdf", "more"));
    const res = await browser.post(job, form);
    assert.equal(res.status, 422);
    assert.match(res.body, /Only one file can be uploaded/);
    assert.deepEqual(await submissions(), []);
  });
});

describe("test mailbox", () => {
  test("filters by recipient, sender (address or @domain) and time window", async () => {
    const deliver = async (body: Record<string, string>) => {
      const res = await fetch(`${site.url}/__mock/mailbox`, { method: "POST", body: JSON.stringify(body) });
      assert.equal(res.status, 201);
      return (await res.json()) as Mail;
    };
    await deliver({ from: "no-reply@mockcorp.myworkday.mock", to: "jobs@autopilot.test", subject: "old", text: "1", receivedAt: "2026-11-15T22:00:00Z" });
    const inWindow = await deliver({ from: "no-reply@mockcorp.myworkday.mock", to: "jobs@autopilot.test", subject: "new", text: "2", receivedAt: "2026-11-15T23:05:00Z" });
    await deliver({ from: "phish@elsewhere.mock", to: "jobs@autopilot.test", subject: "other sender", text: "3", receivedAt: "2026-11-15T23:06:00Z" });
    await deliver({ from: "no-reply@mockcorp.myworkday.mock", to: "harsh@personal.mock", subject: "other recipient", text: "4", receivedAt: "2026-11-15T23:07:00Z" });

    const found = await mail(
      `?to=JOBS@autopilot.test&from=no-reply@mockcorp.myworkday.mock&since=2026-11-15T23:00:00Z&until=2026-11-15T23:30:00Z`,
    );
    assert.deepEqual(found.map((m) => m.subject), ["new"]);
    assert.deepEqual((await mail("?from=@myworkday.mock")).map((m) => m.subject), ["old", "new", "other recipient"]);
    assert.deepEqual(await api<Mail>(`/__mock/mailbox/${inWindow.id}`), inWindow);

    const html = await new Browser().get("/mailbox?to=jobs@autopilot.test");
    assert.match(html.body, /other sender/);
    assert.doesNotMatch(html.body, /other recipient/);

    const bad = await fetch(`${site.url}/__mock/mailbox`, { method: "POST", body: JSON.stringify({ from: "x" }) });
    assert.equal(bad.status, 400);
    assert.equal((await fetch(`${site.url}/__mock/mailbox`, { method: "DELETE" })).status, 204);
    assert.deepEqual(await mail(), []);
  });

  test("mail without a time is stamped with the site clock", async () => {
    clock = new Date("2026-11-16T01:30:00Z");
    const res = await fetch(`${site.url}/__mock/mailbox`, {
      method: "POST",
      body: JSON.stringify({ from: "a@b.mock", to: "c@d.mock", subject: "s", text: "t" }),
    });
    assert.equal(((await res.json()) as Mail).receivedAt, "2026-11-16T01:30:00.000Z");
  });

  test("reset forgets submissions, events, mail and accounts", async () => {
    const browser = new Browser();
    await browser.post("/workday/mockcorp/External/account/create", {
      email: "jobs@autopilot.test",
      password: "a-test-password-1",
      verify_password: "a-test-password-1",
      return_to: "/workday/mockcorp/External/job/2001/apply",
    });
    assert.equal((await mail()).length, 1);
    await fetch(`${site.url}/__mock/reset`, { method: "POST" });
    assert.deepEqual(await mail(), []);
    const signIn = await browser.post("/workday/mockcorp/External/account/signin", {
      email: "jobs@autopilot.test",
      password: "a-test-password-1",
    });
    assert.equal(signIn.status, 401, "the account is gone");
  });
});
