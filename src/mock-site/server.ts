// The mock application site: Greenhouse-, Workday- and Personio-style flows on one
// node:http server, a test mailbox, and an inspection API under /__mock/ that tests
// and the acceptance run use to see what was submitted. Everything lives in memory.

import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { BOARD_POSTINGS, boards, LinkedInState } from "./boards.ts";
import { careers } from "./careers.ts";
import { discoveryApi } from "./discovery.ts";
import { greenhouse, GREENHOUSE_BOARD, GREENHOUSE_JOBS } from "./greenhouse.ts";
import { esc, html, json, notFound, page, type Reply, type Request, type Site } from "./html.ts";
import { Mailbox, type MailQuery } from "./mailbox.ts";
import { personio, PERSONIO_ACCOUNT, PERSONIO_JOBS } from "./personio.ts";
import { Recorder, type Flow } from "./recorder.ts";
import { accountViews, workday, WORKDAY_JOBS, WORKDAY_SITE, WORKDAY_TENANT, WorkdayState } from "./workday.ts";

const MAX_BODY = 25 * 1024 * 1024;

export interface MockSiteOptions {
  port?: number;
  host?: string;
  /** The clock for submissions and mail; tests fix it. */
  now?: () => Date;
  /** Job boards list their unlisted postings too (the acceptance run, issue #73). */
  listUnlisted?: boolean;
  /** Job-board links to a mocked ATS lead to the mock site's own flow, not the real host (#73). */
  localLinks?: boolean;
  /** List only these postings (`{flow}:{job}`); the acceptance run's scenario (#110). */
  only?: ReadonlySet<string>;
}

export interface MockSite {
  /** `http://host:port`, without a trailing slash. */
  url: string;
  mailbox: Mailbox;
  recorder: Recorder;
  /** Forget submissions, events, mail, accounts and saved applications. */
  reset(): void;
  close(): Promise<void>;
}

/** One flow a runbook can be checked against. */
export interface FlowInfo {
  flow: Flow;
  job: string;
  title: string;
  path: string;
  exercises: string[];
}

export const FLOWS: FlowInfo[] = [
  {
    flow: "greenhouse",
    job: "1001",
    title: GREENHOUSE_JOBS["1001"]?.title ?? "",
    path: `/greenhouse/${GREENHOUSE_BOARD}/jobs/1001`,
    exercises: ["hidden duplicate Submit", "success by URL (/confirmation)", "uploads", "screening questions"],
  },
  {
    flow: "greenhouse",
    job: "1002",
    title: GREENHOUSE_JOBS["1002"]?.title ?? "",
    path: `/greenhouse/${GREENHOUSE_BOARD}/jobs/1002`,
    exercises: ["closed posting (redirect to ?error=true)"],
  },
  {
    flow: "greenhouse",
    job: "1003",
    title: GREENHOUSE_JOBS["1003"]?.title ?? "",
    path: `/greenhouse/${GREENHOUSE_BOARD}/jobs/1003`,
    exercises: ["fake CAPTCHA (recaptcha)", "hidden duplicate Submit"],
  },
  {
    flow: "workday",
    job: "2001",
    title: WORKDAY_JOBS["2001"]?.title ?? "",
    path: `/workday/${WORKDAY_TENANT}/${WORKDAY_SITE}/job/2001/apply`,
    exercises: [
      "account creation",
      "email verification (link or code)",
      "upload order (uploads reset filled fields)",
      "review page distinct from success page",
      "screening questions",
    ],
  },
  {
    flow: "workday",
    job: "2002",
    title: WORKDAY_JOBS["2002"]?.title ?? "",
    path: `/workday/${WORKDAY_TENANT}/${WORKDAY_SITE}/job/2002/apply`,
    exercises: ["step cap (questions never end)"],
  },
  {
    flow: "personio",
    job: "3001",
    title: PERSONIO_JOBS["3001"]?.title ?? "",
    path: `/personio/${PERSONIO_ACCOUNT}/job/3001`,
    exercises: ["fake CAPTCHA (turnstile)", "single attachments slot", "cover letter as text", "success by page state"],
  },
  {
    flow: "linkedin",
    job: "4002",
    title: BOARD_POSTINGS.linkedin.find((p) => p.id === "4002")?.title ?? "",
    path: "/boards/linkedin/jobs/view/4002/",
    exercises: [
      "LinkedIn Easy Apply modal (contact, résumé, questions, review)",
      "a stored CV offered and ticked instead of the upload",
      "review page distinct from success page",
      "success by URL (/post-apply/)",
    ],
  },
];

export async function startMockSite(options: MockSiteOptions = {}): Promise<MockSite> {
  const now = options.now ?? (() => new Date());
  const site: Site = {
    recorder: new Recorder(now),
    mailbox: new Mailbox(now),
    now,
    captchaToken: randomUUID(),
    captchaSolved: new Set(),
    listUnlisted: options.listUnlisted ?? false,
    localLinks: options.localLinks ?? false,
    only: options.only ?? null,
  };
  const workdayState = new WorkdayState();
  const linkedinState = new LinkedInState();

  const server: Server = createServer((req, res) => {
    handle(req, site, workdayState, linkedinState)
      .catch((error: unknown) => {
        if (error instanceof HttpError) return json({ error: error.message }, error.status);
        return json({ error: error instanceof Error ? error.message : String(error) }, 500);
      })
      .then((reply) => send(res, reply), () => res.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  const host = address.family === "IPv6" ? `[${address.address}]` : address.address;

  return {
    url: `http://${host}:${address.port}`,
    mailbox: site.mailbox,
    recorder: site.recorder,
    reset() {
      site.recorder.clear();
      site.mailbox.clear();
      site.captchaSolved.clear();
      workdayState.clear();
      linkedinState.clear();
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(res: ServerResponse, reply: Reply): void {
  res.writeHead(reply.status, { "cache-control": "no-store", ...reply.headers });
  res.end(reply.body ?? "");
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY) throw new HttpError(413, "request body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function parseCookies(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0) cookies.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
  }
  return cookies;
}

async function handle(raw: IncomingMessage, site: Site, workdayState: WorkdayState, linkedinState: LinkedInState): Promise<Reply> {
  const origin = `http://${raw.headers.host ?? "localhost"}`;
  const url = new URL(raw.url ?? "/", origin);
  const cookies = parseCookies(raw.headers.cookie);
  let body: Promise<Buffer> | undefined;
  const bodyOnce = (): Promise<Buffer> => (body ??= readBody(raw));
  const req: Request = {
    method: raw.method ?? "GET",
    url,
    origin,
    cookie: (name) => cookies.get(name),
    async form() {
      const contentType = raw.headers["content-type"] ?? "application/x-www-form-urlencoded";
      try {
        return await new Response(new Uint8Array(await bodyOnce()), { headers: { "content-type": contentType } }).formData();
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, "the request body is not a form");
      }
    },
  };

  const segments = url.pathname.split("/").filter((s) => s !== "").map(decodeURIComponent);
  const [head, ...rest] = segments;
  switch (head) {
    case undefined:
      return req.method === "GET" ? indexPage() : notFound();
    case "greenhouse":
      return greenhouse(req, site, rest);
    case "workday":
      return workday(req, site, workdayState, rest);
    case "personio":
      return personio(req, site, rest);
    case "boards":
      return boards(req, site, rest, linkedinState);
    case "careers":
      return careers(req, rest);
    case "api":
      return discoveryApi(req, site, rest);
    case "mailbox":
      return req.method === "GET" && rest.length === 0 ? mailboxPage(site, url) : notFound();
    case "__mock":
      return inspect(req, site, workdayState, linkedinState, rest, bodyOnce);
    default:
      return notFound();
  }
}

async function inspect(
  req: Request,
  site: Site,
  workdayState: WorkdayState,
  linkedinState: LinkedInState,
  rest: string[],
  body: () => Promise<Buffer>,
): Promise<Reply> {
  const [resource, id, ...extra] = rest;
  if (extra.length > 0) return json({ error: "not found" }, 404);
  const params = req.url.searchParams;

  if (resource === "flows" && id === undefined && req.method === "GET") return json({ flows: FLOWS });

  if (resource === "accounts" && id === undefined && req.method === "GET") return json({ accounts: accountViews(workdayState) });

  if (resource === "submissions" && req.method === "GET") {
    if (id !== undefined) {
      const submission = site.recorder.submissions.find((s) => s.id === id);
      return submission === undefined ? json({ error: "no such submission" }, 404) : json(submission);
    }
    const flow = params.get("flow");
    const job = params.get("job");
    return json({
      submissions: site.recorder.submissions.filter(
        (s) => (flow === null || s.flow === flow) && (job === null || s.job === job),
      ),
    });
  }

  if (resource === "events" && id === undefined && req.method === "GET") {
    const flow = params.get("flow");
    const job = params.get("job");
    return json({
      events: site.recorder.events.filter((e) => (flow === null || e.flow === flow) && (job === null || e.job === job)),
    });
  }

  if (resource === "mailbox") {
    if (req.method === "GET" && id !== undefined) {
      const message = site.mailbox.get(id);
      return message === undefined ? json({ error: "no such message" }, 404) : json(message);
    }
    if (req.method === "GET") {
      const query: MailQuery = {};
      for (const key of ["to", "from", "since", "until"] as const) {
        const value = params.get(key);
        if (value !== null) query[key] = value;
      }
      return json({ messages: site.mailbox.search(query) });
    }
    if (req.method === "POST" && id === undefined) {
      let mail: unknown;
      try {
        mail = JSON.parse((await body()).toString("utf8"));
      } catch {
        return json({ error: "body must be JSON" }, 400);
      }
      const m = mail as Record<string, unknown>;
      if (!["from", "to", "subject", "text"].every((k) => typeof m[k] === "string")) {
        return json({ error: "from, to, subject and text are required strings" }, 400);
      }
      if (m["receivedAt"] !== undefined && typeof m["receivedAt"] !== "string") {
        return json({ error: "receivedAt must be an ISO timestamp" }, 400);
      }
      try {
        const message = site.mailbox.deliver({
          from: m["from"] as string,
          to: m["to"] as string,
          subject: m["subject"] as string,
          text: m["text"] as string,
          ...(typeof m["receivedAt"] === "string" ? { receivedAt: m["receivedAt"] } : {}),
        });
        return json(message, 201);
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : String(error) }, 400);
      }
    }
    if (req.method === "DELETE" && id === undefined) {
      site.mailbox.clear();
      return { status: 204 };
    }
  }

  if (resource === "captcha-solved" && id === undefined && req.method === "POST") {
    const flow = params.get("flow");
    const job = params.get("job");
    if (flow === null || job === null || !["greenhouse", "personio"].includes(flow)) return json({ error: "flow (greenhouse or personio) and job are required" }, 400);
    site.captchaSolved.add(`${flow}:${job}`);
    site.recorder.event(flow as "greenhouse" | "personio", job, "captcha-solved", "by the user");
    return json({ solved: [...site.captchaSolved] });
  }

  if (resource === "reset" && id === undefined && req.method === "POST") {
    site.recorder.clear();
    site.mailbox.clear();
    site.captchaSolved.clear();
    workdayState.clear();
    linkedinState.clear();
    return { status: 204 };
  }
  return json({ error: "not found" }, 404);
}

function indexPage(): Reply {
  const rows = FLOWS.map(
    (f) =>
      `<tr><td>${f.flow}</td><td><a href="${f.path}">${esc(f.title)}</a></td><td>${f.exercises.map(esc).join("; ")}</td></tr>`,
  ).join("");
  return html(
    page({
      title: "Mock application site",
      kind: "index",
      body: `<h1>Mock application site</h1>
<table><tr><th>System</th><th>Job</th><th>Exercises</th></tr>${rows}</table>
<p>Job boards: <a href="/boards/linkedin/jobs/search/?keywords=Werkstudent">LinkedIn (company links and Easy Apply)</a> · <a href="/boards/xing/jobs/search?keywords=Werkstudent">XING (its own form, and redirects)</a> · <a href="/boards/stepstone/jobs/werkstudent/in-deutschland">StepStone (checkpoint)</a> · <a href="/boards/indeed/jobs?q=Werkstudent">Indeed (login wall)</a></p>
<p><a href="/mailbox">Test mailbox</a> · <a href="/__mock/submissions">Submissions (JSON)</a> · <a href="/__mock/events">Events (JSON)</a></p>`,
    }),
  );
}

function mailboxPage(site: Site, url: URL): Reply {
  const to = url.searchParams.get("to");
  const messages = site.mailbox.search(to === null ? {} : { to }).reverse();
  const linkify = (text: string): string => esc(text).replace(/https?:\/\/[^\s<]+/g, (link) => `<a href="${link}">${link}</a>`);
  const items = messages
    .map(
      (m) =>
        `<article data-message="${esc(m.id)}"><h3>${esc(m.subject)}</h3><p>From ${esc(m.from)} to ${esc(m.to)} at ${esc(m.receivedAt)}</p><pre>${linkify(m.text)}</pre></article>`,
    )
    .join("");
  return html(
    page({
      title: "Test mailbox",
      kind: "mailbox",
      body: `<h1>Test mailbox</h1>${items === "" ? "<p>No mail yet.</p>" : items}`,
    }),
  );
}
