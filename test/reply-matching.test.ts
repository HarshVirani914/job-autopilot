// A company name inside a longer one (MockCo in MockCorp) must not take the longer
// company's mail. Found by the Claude acceptance run: both MockCorp Workday mails were
// filed under the MockCo Greenhouse job.

import assert from "node:assert/strict";
import { test } from "node:test";

import type { Mail } from "../src/accounts/mail.ts";
import type { SentApplication } from "../src/pipeline/store.ts";
import { matchApplication } from "../src/replies/replies.ts";

const app = (jobId: string, system: string, company: string, role: string): SentApplication => ({
  runId: "run-1",
  jobId,
  system,
  applyUrl: `https://${company.toLowerCase()}.example/apply`,
  company,
  role,
  folder: null,
  submittedAt: "2026-11-27T20:00:00.000Z",
  screenshot: null,
});

const sent = [app("g1", "greenhouse", "MockCo", "Werkstudent Machine Learning"), app("w1", "workday", "MockCorp", "Working Student AI Engineering")];
const senders = new Map([
  ["run-1/g1", ["@greenhouse-mail.mock"]],
  ["run-1/w1", ["@mockcorp.myworkday.mock"]],
]);
const mail = (from: string, subject: string): Mail => ({ id: "m1", from, receivedAt: "2026-11-27T21:00:00.000Z", subject, text: "" });

test("a mail from MockCorp's tenant answers the MockCorp application, not MockCo", () => {
  const { app: found } = matchApplication(sent, senders, mail("no-reply@mockcorp.myworkday.mock", "MockCorp: we received your application"));
  assert.equal(found?.jobId, "w1");
});

test("a mail naming MockCo still answers the MockCo application", () => {
  const { app: found } = matchApplication(sent, senders, mail("no-reply@us.greenhouse-mail.mock", "Thank you for applying to MockCo"));
  assert.equal(found?.jobId, "g1");
});
