// What the mock site saw: every accepted submission with its fields and files, and an
// event log of the attempts that did not submit (hidden Submit, missing CAPTCHA,
// invalid form, upload reset, step pages), so tests can check what an agent sent.

import { randomUUID } from "node:crypto";
import { sha256Hex } from "../util/hash.ts";

/** board: a job board's own application form (issue #68). linkedin: LinkedIn's Easy Apply (issue #71). */
export type Flow = "greenhouse" | "workday" | "personio" | "board" | "linkedin";

export interface UploadedFile {
  /** The form field the file came in. */
  field: string;
  filename: string;
  contentType: string;
  size: number;
  sha256: string;
}

export interface Submission {
  id: string;
  flow: Flow;
  company: string;
  job: string;
  submittedAt: string;
  /** The Workday account that applied; absent for flows without accounts. */
  account?: string;
  fields: Record<string, string>;
  /** In the order they were uploaded. */
  files: UploadedFile[];
}

export type EventKind =
  | "submitted"
  | "already-applied"
  | "hidden-submit"
  | "captcha-missing"
  | "captcha-solved"
  | "invalid"
  | "closed-posting"
  | "fields-reset-by-upload"
  | "filled-fields-lost"
  | "step";

export interface SiteEvent {
  at: string;
  flow: Flow;
  job: string;
  kind: EventKind;
  detail?: string;
}

export class Recorder {
  readonly submissions: Submission[] = [];
  readonly events: SiteEvent[] = [];
  readonly #now: () => Date;

  constructor(now: () => Date) {
    this.#now = now;
  }

  submit(entry: Omit<Submission, "id" | "submittedAt">): Submission {
    const submission: Submission = { id: randomUUID(), submittedAt: this.#now().toISOString(), ...entry };
    this.submissions.push(submission);
    this.event(entry.flow, entry.job, "submitted", submission.id);
    return submission;
  }

  event(flow: Flow, job: string, kind: EventKind, detail?: string): void {
    const event: SiteEvent = { at: this.#now().toISOString(), flow, job, kind };
    if (detail !== undefined) event.detail = detail;
    this.events.push(event);
  }

  clear(): void {
    this.submissions.length = 0;
    this.events.length = 0;
  }
}

/** The non-empty files of a form, in form order. */
export async function filesOf(form: FormData): Promise<UploadedFile[]> {
  const files: UploadedFile[] = [];
  for (const [field, value] of form.entries()) {
    if (typeof value === "string" || value.size === 0 || value.name === "") continue;
    const bytes = Buffer.from(await value.arrayBuffer());
    files.push({
      field,
      filename: value.name,
      contentType: value.type || "application/octet-stream",
      size: bytes.length,
      sha256: sha256Hex(bytes),
    });
  }
  return files;
}

/** The string fields of a form; a repeated field keeps its last value. */
export function fieldsOf(form: FormData, omit: string[] = []): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [name, value] of form.entries()) {
    if (typeof value === "string" && !omit.includes(name)) fields[name] = value;
  }
  return fields;
}
