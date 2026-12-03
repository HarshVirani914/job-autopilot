// The PDFs written for a job: the user lists and opens them, and nothing outside the job's
// application folder is served.

import assert from "node:assert/strict";
import { readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { applyingCore } from "./core-apply-kit.ts";

test("the user lists and opens the PDFs written for a job, and only those", async (t) => {
  const { give, jobId, data } = await applyingCore(t);
  const [folder] = readdirSync(join(data, "applications"));
  const dir = join(data, "applications", folder as string);
  writeFileSync(join(dir, "cv.pdf"), "%PDF-cv");
  writeFileSync(join(dir, "cover-letter.pdf"), "%PDF-letter");
  writeFileSync(join(data, "secret.pdf"), "%PDF-secret");
  symlinkSync(join(data, "secret.pdf"), join(dir, "linked.pdf"));
  const { files } = await give("list_job_documents", { job_id: jobId }, "dashboard");
  assert.deepEqual(files.map((f: { file: string }) => f.file), ["cv.pdf", "cover-letter.pdf"]);
  const cv = await give("get_job_document", { job_id: jobId, file: "cv.pdf" }, "dashboard");
  assert.equal(Buffer.from(cv["content"], "base64").toString(), "%PDF-cv");
  for (const file of ["linked.pdf", "../../secret.pdf", "fit.md"]) {
    await assert.rejects(give("get_job_document", { job_id: jobId, file }, "dashboard"), { name: "Refusal" }, file);
  }
  await assert.rejects(give("get_job_document", { job_id: jobId, file: "cv.pdf" }), { name: "Refusal" });
});
