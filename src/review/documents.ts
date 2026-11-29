// The documents each application got (#106): a read-only look at the PDFs tailoring wrote
// into the job's application folder (applications/{Company}_{Role}), the CV and
// the cover letter, per run. Nothing here changes anything; the user opens a PDF to spot a
// serious problem and fixes it in the user data directory afterwards.
//
// A file is served only when it is a PDF directly inside the folder the job's draft names,
// and that folder lies inside applications/ (real paths, so no link leads out).

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";

import type { RunStore } from "../pipeline/store.ts";
import { ReviewError } from "./morning.ts";

export interface DocumentFile {
  name: string;
  /** What the file is, for the button: CV, cover letter, or the file name. */
  label: string;
  bytes: number;
  modifiedAt: string;
}

export interface DocumentItem {
  id: string;
  company: string | null;
  title: string | null;
  state: string;
  reason: string | null;
  score: number | null;
  /** The application folder under applications/, or null when it is gone. */
  folder: string | null;
  files: DocumentFile[];
}

export interface DocumentsView {
  runs: { id: string; startedAt: string; status: string; dryRun: boolean; applyOnly: boolean }[];
  runId: string | null;
  items: DocumentItem[];
}

const LABELS: Record<string, string> = { "cv.pdf": "CV", "cover-letter.pdf": "Cover letter" };
const PDF = /^[\w.-]+\.pdf$/i;

export function documentsView(store: RunStore, dataDir: string | null, wanted: string | null): DocumentsView {
  const runs = store.lifecycle.runs();
  const run = wanted ? runs.find((r) => r.id === wanted) : runs[0];
  if (wanted && !run) throw new ReviewError(404, `No run ${wanted}.`);
  const items: DocumentItem[] = [];
  if (run) {
    const jobs = new Map(store.jobs.jobs(run.id).map((j) => [j.id, j]));
    for (const draft of store.drafts.drafts(run.id)) {
      const job = jobs.get(draft.jobId);
      if (!job) continue;
      const dir = applicationDir(dataDir, draft.app);
      items.push({
        id: job.id,
        company: job.company,
        title: job.title,
        state: job.state,
        reason: job.reason,
        score: job.score,
        folder: dir ? draft.app : null,
        files: dir ? pdfs(dir) : [],
      });
    }
  }
  return {
    runs: runs.map((r) => ({ id: r.id, startedAt: r.startedAt, status: r.status, dryRun: r.dryRun, applyOnly: r.applyOnly })),
    runId: run?.id ?? null,
    items,
  };
}

/** The bytes of one PDF of a job's application folder in a run; 404 for anything else. */
export function documentFile(store: RunStore, dataDir: string | null, runId: string | null, jobId: string, name: string): Buffer {
  const run = runId ? store.lifecycle.run(runId) : store.lifecycle.runs()[0];
  const draft = run ? store.drafts.drafts(run.id).find((d) => d.jobId === jobId) : undefined;
  const dir = draft ? applicationDir(dataDir, draft.app) : null;
  if (!dir || !PDF.test(name)) throw new ReviewError(404, "No such document.");
  const file = join(dir, name);
  let real: string;
  try {
    real = realpathSync(file);
  } catch {
    throw new ReviewError(404, "No such document.");
  }
  if (!real.startsWith(dir + sep) || !statSync(real).isFile()) throw new ReviewError(404, "No such document.");
  return readFileSync(real);
}

/** The real path of the application folder, when it is a folder inside applications/. */
function applicationDir(dataDir: string | null, app: string): string | null {
  if (!dataDir || !app || app.includes("/") || app.includes("\\") || app === "." || app === "..") return null;
  const base = join(dataDir, "applications");
  if (!existsSync(base) || !existsSync(join(base, app))) return null;
  const root = realpathSync(base);
  const dir = realpathSync(join(base, app));
  return dir.startsWith(root + sep) && statSync(dir).isDirectory() ? dir : null;
}

function pdfs(dir: string): DocumentFile[] {
  const order = (n: string): number => (n === "cv.pdf" ? 0 : n === "cover-letter.pdf" ? 1 : 2);
  return readdirSync(dir)
    .filter((n) => PDF.test(n) && statSync(join(dir, n)).isFile())
    .sort((a, b) => order(a) - order(b) || a.localeCompare(b))
    .map((name) => {
      const st = statSync(join(dir, name));
      return { name, label: LABELS[name] ?? name, bytes: st.size, modifiedAt: st.mtime.toISOString() };
    });
}
