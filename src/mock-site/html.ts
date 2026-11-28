// Replies and HTML helpers shared by the mock flows. Every page carries its kind in
// `<body data-page="…">`, so success can be told from page state as well as URL.

import type { Mailbox } from "./mailbox.ts";
import type { Recorder } from "./recorder.ts";

export interface Reply {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

/** One request, as the flows see it. */
export interface Request {
  method: string;
  url: URL;
  /** `http://host:port` as the client addressed the site, for links in mail. */
  origin: string;
  form(): Promise<FormData>;
  cookie(name: string): string | undefined;
}

/** State shared by the flows of one running site. */
export interface Site {
  recorder: Recorder;
  mailbox: Mailbox;
  now: () => Date;
  /** The value a ticked fake CAPTCHA sends; changes on every start. */
  captchaToken: string;
  /**
   * The fake CAPTCHAs a person solved (`{flow}:{job}`, see POST /__mock/captcha-solved): the
   * acceptance run's morning, where the user solves one in their own tab, which the checker
   * cannot click. A form accepts a submit for a solved posting without the ticked box.
   */
  captchaSolved: Set<string>;
  /** Job boards list their unlisted postings too (the acceptance run, issue #73). */
  listUnlisted: boolean;
  /**
   * Job-board links to a company's ATS page lead to the mock site's own flow instead of
   * the real host (job-boards.greenhouse.io/mockco/... becomes /greenhouse/mockco/...), so
   * a browser with internet access never leaves the mock site (the acceptance run, #73).
   */
  localLinks: boolean;
  /**
   * The postings (`{flow}:{job}`) the discovery APIs and the board search pages list; null
   * lists them all. The acceptance run lists only its scenario's (docs/acceptance.md). A
   * posting not listed is still served at its own address.
   */
  only: ReadonlySet<string> | null;
}

/** Whether a submitted fake CAPTCHA is accepted: the site's token, or the posting solved by a person. */
export function captchaPassed(site: Site, flow: string, job: string, sent: unknown): boolean {
  return sent === site.captchaToken || site.captchaSolved.has(`${flow}:${job}`);
}

/** Whether a posting is listed on this site. */
export function listed(site: Site, key: string): boolean {
  return site.only === null || site.only.has(key);
}

export function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function html(body: string, status = 200, headers: Record<string, string> = {}): Reply {
  return { status, headers: { "content-type": "text/html; charset=utf-8", ...headers }, body };
}

export function redirect(location: string, status = 303, headers: Record<string, string> = {}): Reply {
  return { status, headers: { location, ...headers }, body: "" };
}

export function json(value: unknown, status = 200): Reply {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: `${JSON.stringify(value, null, 2)}\n`,
  };
}

export function notFound(): Reply {
  return html(page({ title: "Not found", kind: "not-found", body: "<h1>Page not found</h1>" }), 404);
}

const STYLE = `
body{font:15px/1.5 system-ui,sans-serif;margin:0;background:#f6f7f9;color:#1d2330}
header{padding:12px 24px;color:#fff}
main{max-width:720px;margin:24px auto;background:#fff;padding:24px 32px;border-radius:8px}
label{display:block;margin:14px 0 4px;font-weight:600}
input[type=text],input[type=email],input[type=tel],input[type=password],select,textarea{width:100%;box-sizing:border-box;padding:7px;border:1px solid #c5cad3;border-radius:4px;font:inherit}
textarea{min-height:110px}
button{margin-top:18px;padding:9px 18px;border:0;border-radius:4px;background:#2459c4;color:#fff;font:inherit;cursor:pointer}
button.secondary{background:#6b7280}
.error{background:#fde8e8;border:1px solid #f3b4b4;padding:8px 12px;border-radius:4px}
.notice{background:#eef4ff;border:1px solid #bcd0f7;padding:8px 12px;border-radius:4px}
.fake-captcha{margin-top:18px;display:inline-flex;gap:10px;align-items:center;border:1px solid #c5cad3;padding:12px 16px;border-radius:4px;background:#fafafa}
.fake-captcha label{margin:0}
.req{color:#b42318}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #e5e7eb;padding:6px;text-align:left;vertical-align:top}
pre{white-space:pre-wrap;background:#f3f4f6;padding:8px;border-radius:4px}
`;

export function page(options: {
  title: string;
  /** Written to `<body data-page>`. */
  kind: string;
  body: string;
  /** Header bar colour, one per mock system. */
  brand?: string;
  /** More attributes on `<main>`, for page state such as `data-application-state`. */
  main?: Record<string, string>;
}): string {
  const mainAttrs = Object.entries(options.main ?? {})
    .map(([k, v]) => ` ${k}="${esc(v)}"`)
    .join("");
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(options.title)}</title><style>${STYLE}</style></head>
<body data-page="${esc(options.kind)}">
<header style="background:${options.brand ?? "#374151"}">Mock application site</header>
<main${mainAttrs}>
${options.body}
</main>
</body>
</html>
`;
}

export interface FieldSpec {
  name: string;
  label: string;
  type?: "text" | "email" | "tel" | "password" | "textarea" | "select" | "file" | "checkbox";
  required?: boolean;
  options?: string[];
  /** For file inputs. */
  accept?: string;
}

/** One labelled form control, filled with `value`. */
export function field(spec: FieldSpec, value = ""): string {
  const id = `f_${spec.name}`;
  const req = spec.required ? " required" : "";
  const mark = spec.required ? ' <span class="req">*</span>' : "";
  const label = `<label for="${id}">${esc(spec.label)}${mark}</label>`;
  switch (spec.type ?? "text") {
    case "textarea":
      return `${label}<textarea id="${id}" name="${spec.name}"${req}>${esc(value)}</textarea>`;
    case "select": {
      const opts = ["", ...(spec.options ?? [])]
        .map((o) => `<option value="${esc(o)}"${o === value ? " selected" : ""}>${o === "" ? "Select…" : esc(o)}</option>`)
        .join("");
      return `${label}<select id="${id}" name="${spec.name}"${req}>${opts}</select>`;
    }
    case "file":
      return `${label}<input id="${id}" type="file" name="${spec.name}"${spec.accept ? ` accept="${spec.accept}"` : ""}${req}>`;
    case "checkbox":
      return `<label><input id="${id}" type="checkbox" name="${spec.name}" value="yes"${value === "yes" ? " checked" : ""}${req}> ${esc(spec.label)}${mark}</label>`;
    default:
      return `${label}<input id="${id}" type="${spec.type ?? "text"}" name="${spec.name}" value="${esc(value)}"${req}>`;
  }
}

/** Names of required text fields left empty, and required files missing. */
export function missing(specs: FieldSpec[], values: Record<string, string>, fileFields: string[] = []): string[] {
  return specs
    .filter((s) => s.required)
    .filter((s) => (s.type === "file" ? !fileFields.includes(s.name) : (values[s.name] ?? "").trim() === ""))
    .map((s) => s.label);
}

export function errorBox(problems: string[]): string {
  if (problems.length === 0) return "";
  return `<div class="error" role="alert"><strong>Please fix the following:</strong><ul>${problems
    .map((p) => `<li>${esc(p)}</li>`)
    .join("")}</ul></div>`;
}

/**
 * A fake CAPTCHA: a checkbox that sends the site's token. A person can tick it; the
 * runbooks treat it as a point to stop and flag. `data-fake-captcha` names the kind.
 */
export function fakeCaptcha(kind: string, token: string, solved = false): string {
  // Once a person solved it (POST /__mock/captcha-solved) the widget shows as completed, as a
  // real one does: ticked and locked, so an agent reading the page sees the check is done.
  if (solved) {
    // No check markers any more (the browser proxy blocks a page while one shows): a completed
    // check is a plain "verified" note, and the form is the agent's again.
    return `<div class="fake-captcha" data-solved="true" role="group" aria-label="Verification">
<input id="verified" type="checkbox" checked disabled>
<label for="verified">Verified: you completed the check</label>
</div>`;
  }
  return `<div class="fake-captcha" data-fake-captcha="${esc(kind)}" role="group" aria-label="CAPTCHA">
<input id="fake_captcha" type="checkbox" name="fake_captcha" value="${esc(token)}">
<label for="fake_captcha">I am human (${esc(kind)} placeholder)</label>
</div>`;
}
