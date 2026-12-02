// What a test playing the applying agent needs: a browser that shows whatever page the test
// puts in it, and runs taken as far as tailored or staged jobs through commands alone.

import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { PDFDocument } from "pdf-lib";

import type { PageBrowser } from "../src/applying/page.ts";
import { Settings } from "../src/settings/store.ts";
import { FRONT_MATTER, tailoringCore, type TaskKit } from "./core-tasks-kit.ts";

export const LIBRARY = new URL("./fixtures/resumes/library", import.meta.url).pathname;
export const FAKE_CV = new URL("./fixtures/fake-cv.mjs", import.meta.url).pathname;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");

export interface FakeBrowser extends PageBrowser {
  /** The page the browser shows from now on. */
  show(url: string, html?: string): void;
}

export function fakeBrowser(): FakeBrowser {
  let page = { url: "about:blank", html: "" };
  return {
    show: (url, html = "<html></html>") => void (page = { url, html }),
    async callTool(name) {
      if (name === "browser_take_screenshot") return { isError: false, text: "", images: [PNG] };
      return { isError: false, text: `AUTOPILOT_PAGE_${Buffer.from(JSON.stringify(page)).toString("base64")}`, images: [] };
    },
    scrub: async (text) => text,
  };
}

/** The confirmation page of the application at `applyUrl`, by the Greenhouse runbook's rule. */
export const confirmationOf = (applyUrl: string): string => `${new URL(applyUrl).origin}/confirmation`;

export function setSetting(data: string, key: string, value: unknown): void {
  const settings = Settings.open(data);
  settings.set(key, value, "test");
  settings.close();
}

/** Makes the user data of a run's directory ready to tailor and stage: the library and real PDFs, which staging merges. */
export async function readyToStage(data: string): Promise<void> {
  cpSync(LIBRARY, join(data, "library"), { recursive: true });
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const bytes = await pdf.save();
  for (const file of ["transcript.pdf", "enrollment-certificate.pdf"]) writeFileSync(join(data, "documents", file), bytes);
}

/** Does the next tailoring task, with nothing the gate would hold; returns its job. */
export async function tailorNext(give: TaskKit["give"], musts = ["Python experience"]): Promise<string> {
  const task = (await give("next_task"))["task"];
  const on = (command: string, input: Record<string, unknown> = {}) => give(command, { task_id: task.id, ...input });
  await on("record_job_posting", { front_matter: { ...FRONT_MATTER, must_haves: musts } });
  await on("run_cv", { command: "fit" });
  await on("record_fit", { judgements: [], verdict: "apply", reason: "fits" });
  await on("build_application");
  await on("report_task", { outcome: "done" });
  return task.jobId as string;
}

/** A run whose jobs are tailored and staged without asking, with a browser for the applying agent. */
export async function applyingCore(t: TestContext, options: { batch?: number } = {}) {
  const browser = fakeBrowser();
  const kit = await tailoringCore(t, { batch: options.batch ?? 1, env: { AUTOPILOT_CV_SCRIPT: FAKE_CV }, browser });
  await readyToStage(kit.data);
  setSetting(kit.data, "pipeline.approval.new_system", false);
  const jobId = await tailorNext(kit.give);
  await kit.settle(jobId, "staged");
  return { ...kit, browser, jobId };
}
