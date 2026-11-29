// `otium doctor`: everything a night needs, checked in the order init sets it up,
// each with the command that fixes it. Never prints a secret. The online checks sign in
// to the mailbox and call the model endpoint; --offline skips them.

import { readdirSync } from "node:fs";
import { join } from "node:path";

import { loadBoards } from "../boards/config.ts";
import { modelEnv, modelNames } from "../config/model-env.ts";
import { ago, readSessions, SESSION_FRESH_HOURS, sessionAgeHours } from "../boards/session.ts";
import { agentChecks } from "./agent-check.ts";
import { type Context, mailProvider } from "./context.ts";
import { listModels, mailboxSignIn, mailflareKey, pingModel } from "./probes.ts";
import { SERVICES } from "./system.ts";
import { updateChecks } from "./update.ts";
import { EXAMPLE_ACCOUNT, EXAMPLE_NAME, YamlFile } from "./yamlfile.ts";

export type Status = "ok" | "warn" | "fail";

export interface Check {
  section: string;
  label: string;
  status: Status;
  detail?: string;
  /** A command or step that fixes it. */
  fix?: string;
}

export const HERMES_INSTALL = "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash";
export const NODE_MAJOR = 26;

export interface Tool {
  id: string;
  label: string;
  present(ctx: Context): boolean;
  /** fail: a night cannot run without it; warn: works, but worse. */
  missing: Exclude<Status, "ok">;
  why: string;
  /** A Homebrew formula or cask that installs it. */
  brew?: string;
  fix: string;
}

export const TOOLS: Tool[] = [
  {
    id: "chrome",
    label: "Google Chrome",
    present: (ctx) => ctx.system.exists("/Applications/Google Chrome.app") || ctx.system.exists(join(ctx.system.home, "Applications/Google Chrome.app")),
    missing: "fail",
    why: "the agent applies in a Chrome window of its own",
    brew: "--cask google-chrome",
    fix: "brew install --cask google-chrome",
  },
  {
    id: "chromium",
    label: "Chromium for PDFs",
    present: (ctx) => playwrightChromium(ctx),
    missing: "fail",
    why: "prints the CV and cover letter",
    fix: "npx playwright install chromium",
  },
  {
    id: "poppler",
    label: "poppler (pdftotext)",
    present: (ctx) => Boolean(ctx.system.which("pdftotext") && ctx.system.which("pdfinfo")),
    missing: "fail",
    why: "the ATS check reads the PDFs back",
    brew: "poppler",
    fix: "brew install poppler",
  },
  {
    id: "age",
    label: "age",
    present: (ctx) => Boolean(ctx.system.which("age") && ctx.system.which("age-keygen")),
    missing: "fail",
    why: "encrypts the portal passwords",
    brew: "age",
    fix: "brew install age",
  },
  {
    id: "hermes",
    label: "Hermes Agent",
    present: (ctx) => Boolean(ctx.system.which("hermes")),
    missing: "fail",
    why: "the agent that runs the nights",
    fix: HERMES_INSTALL,
  },
  {
    id: "notifier",
    label: "terminal-notifier",
    present: (ctx) => Boolean(ctx.system.which("terminal-notifier")),
    missing: "warn",
    why: "a click on a notification opens the job",
    brew: "terminal-notifier",
    fix: "brew install terminal-notifier",
  },
];

function playwrightChromium(ctx: Context): boolean {
  const dir = ctx.env["PLAYWRIGHT_BROWSERS_PATH"] || join(ctx.system.home, "Library/Caches/ms-playwright");
  try {
    return readdirSync(dir).some((d) => d.startsWith("chromium"));
  } catch {
    return false;
  }
}

/** Every check in the order init sets things up; `online` adds the mailbox and model calls. Output never holds a secret. */
export async function runChecks(ctx: Context, options: { online: boolean }): Promise<Check[]> {
  const out: Check[] = [];
  const add = (c: Check) => out.push(c);

  // Tools
  const major = Number(process.versions.node.split(".")[0]);
  add(major >= NODE_MAJOR
    ? { section: "Tools", label: `Node ${process.versions.node}`, status: "ok" }
    : { section: "Tools", label: `Node ${process.versions.node}`, status: "fail", detail: `Node ${NODE_MAJOR} or newer is needed`, fix: "brew install node" });
  add(ctx.system.exists(join(ctx.root, "node_modules", "@modelcontextprotocol"))
    ? { section: "Tools", label: "npm packages", status: "ok" }
    : { section: "Tools", label: "npm packages", status: "fail", fix: "npm ci" });
  for (const tool of TOOLS) {
    add(tool.present(ctx)
      ? { section: "Tools", label: tool.label, status: "ok" }
      : { section: "Tools", label: tool.label, status: tool.missing, detail: tool.why, fix: tool.fix });
  }

  out.push(...(await updateChecks(ctx, options)));

  // Your data
  const S = "Your data";
  const { dataDir, profilePath, pipelinePath } = ctx.paths;
  if (!ctx.system.exists(dataDir)) {
    add({ section: S, label: "User data directory", status: "fail", detail: `${dataDir} does not exist`, fix: "otium init" });
  } else {
    add({ section: S, label: "User data directory", status: "ok", detail: dataDir });
    if (!ctx.system.exists(profilePath)) add({ section: S, label: "Profile", status: "fail", detail: `no ${profilePath}`, fix: "otium init" });
    else {
      try {
        const profile = new YamlFile(profilePath);
        const name = profile.str(["personal", "full_name"]);
        if (!name || name === EXAMPLE_NAME) add({ section: S, label: "Profile", status: "fail", detail: "still the example person", fix: "otium init" });
        else add({ section: S, label: "Profile", status: "ok", detail: name });
        const empty = profile.emptyFields(["application_details"]);
        add(empty.length
          ? { section: S, label: "Form details", status: "warn", detail: `empty, left for you on each form: ${empty.join(", ")}`, fix: "otium init" }
          : { section: S, label: "Form details", status: "ok" });
      } catch (error) {
        add({ section: S, label: "Profile", status: "fail", detail: (error as Error).message });
      }
    }
  }

  // Mailbox
  const M = "Mailbox";
  const provider = mailProvider(ctx.env);
  let address = "";
  try {
    address = ctx.system.exists(pipelinePath) ? new YamlFile(pipelinePath).str(["accounts", "address"]) : "";
  } catch {
    address = "";
  }
  if (provider === "none") {
    add({ section: M, label: "Mailbox", status: "warn", detail: "none: no portal accounts are made and replies are not read", fix: "otium init" });
  } else {
    const service = provider === "imap" ? SERVICES.imap : SERVICES.mailflare;
    const where = provider === "imap" ? `${ctx.env["AUTOPILOT_IMAP_USER"] ?? "?"} at ${ctx.env["AUTOPILOT_IMAP_HOST"] ?? "?"}` : (ctx.env["MAILFLARE_MCP_URL"] ?? "MAILFLARE_MCP_URL not set");
    add({ section: M, label: provider === "imap" ? "IMAP" : "Mailflare", status: "ok", detail: where });
    if (!address || address === EXAMPLE_ACCOUNT) add({ section: M, label: "Account address", status: "fail", detail: address ? "still the example address" : "accounts.address is empty in pipeline.yml", fix: "otium init" });
    else add({ section: M, label: "Account address", status: "ok", detail: address });
    const secret = await ctx.system.keychain.get(service);
    if (!secret) add({ section: M, label: "Keychain", status: "fail", detail: `${service} missing`, fix: "otium init" });
    else {
      add({ section: M, label: "Keychain", status: "ok", detail: `${service} present` });
      if (options.online && address && address !== EXAMPLE_ACCOUNT) {
        if (provider === "imap") {
          try {
            const source = ctx.system.mailSource({ ...ctx.env, AUTOPILOT_MAIL: "imap", AUTOPILOT_IMAP_PASSWORD: secret });
            const r = await mailboxSignIn(source!, address);
            add(r.ok ? { section: M, label: "Sign-in", status: "ok", detail: `searched for mail to ${address}` } : { section: M, label: "Sign-in", status: "fail", detail: r.error });
          } catch (error) {
            add({ section: M, label: "Sign-in", status: "fail", detail: (error as Error).message });
          }
        } else {
          // The user's own address may be allowed too, so employer replies sent there are read.
          let own = "";
          try {
            own = new YamlFile(profilePath).str(["personal", "email"]);
          } catch {
            own = "";
          }
          for (const f of await mailflareKey(ctx.system.fetch, ctx.env["MAILFLARE_MCP_URL"] ?? "", secret, address, own)) {
            add({ section: M, label: "Mailflare key", status: f.ok ? "ok" : "fail", detail: f.message });
          }
        }
      }
    }
  }

  // Model
  const L = "Model";
  const api = modelEnv(ctx.env, "API");
  if (!api) add({ section: L, label: "Endpoint", status: "fail", detail: "no model endpoint is set (AUTOPILOT_MODEL_API); there is no built-in one", fix: "otium init model" });
  else {
    add({ section: L, label: "Endpoint", status: "ok", detail: api });
    const key = await ctx.system.keychain.get(SERVICES.model);
    if (!key) add({ section: L, label: "Keychain", status: "fail", detail: `${SERVICES.model} missing`, fix: "otium init" });
    else {
      add({ section: L, label: "Keychain", status: "ok", detail: `${SERVICES.model} present` });
      const models = modelNames(ctx.env, "MODELS");
      if (!models.length) add({ section: L, label: "Models", status: "fail", detail: "AUTOPILOT_MODEL_MODELS is not set", fix: "otium init model" });
      if (options.online && models.length) {
        const listed = await listModels(ctx.system.fetch, api, key);
        if (listed.ok && listed.models.length) {
          const unknown = [...models, ...modelNames(ctx.env, "VISION_MODELS")].filter((m) => !listed.models.includes(m));
          add(unknown.length
            ? { section: L, label: "Models", status: "warn", detail: `not listed by the endpoint: ${unknown.join(", ")}` }
            : { section: L, label: "Models", status: "ok", detail: models.join(", ") });
        }
        const ping = await pingModel(ctx.system.fetch, api, key, models[0] as string);
        add(ping.ok
          ? { section: L, label: "Answer", status: "ok", detail: `${models[0]} answered in ${(ping.ms / 1000).toFixed(1)} s` }
          : { section: L, label: "Answer", status: "fail", detail: ping.error });
      } else if (models.length) add({ section: L, label: "Models", status: "ok", detail: models.join(", ") });
    }
  }

  // Vault
  const vault = await ctx.system.keychain.get(SERVICES.vault);
  if (!vault) add({ section: "Passwords", label: "Vault key", status: "fail", detail: `${SERVICES.vault} missing`, fix: "otium init" });
  else if (!vault.startsWith("AGE-SECRET-KEY-")) add({ section: "Passwords", label: "Vault key", status: "fail", detail: "not an age identity" });
  else add({ section: "Passwords", label: "Vault key", status: "ok" });

  // Job boards: the agent never logs in, so each board's session in its Chrome profile must
  // be signed in before the night (otium login).
  const B = "Job boards";
  let sites: string[] = [];
  try {
    sites = loadBoards(ctx.env["AUTOPILOT_SEARCH"] ?? join(ctx.root, "search.yml")).sites;
  } catch {
    sites = [];
  }
  const sessions = readSessions(ctx.env["AUTOPILOT_BOARD_SESSIONS"] ?? join(ctx.root, "runs", "board-sessions.json"));
  const now = new Date();
  for (const site of sites) {
    const record = sessions[site as keyof typeof sessions];
    const fix = "otium login";
    if (!record) add({ section: B, label: site, status: "warn", detail: "never checked", fix });
    else {
      const hours = sessionAgeHours(record, now);
      const when = ago(hours);
      if (record.status === "logged-in") add(hours > SESSION_FRESH_HOURS ? { section: B, label: site, status: "warn", detail: `signed in ${when}; check again before a night`, fix } : { section: B, label: site, status: "ok", detail: `signed in, checked ${when}` });
      else add({ section: B, label: site, status: "warn", detail: `${record.status === "checkpoint" ? "a security check" : "signed out"} ${when}: the run leaves it alone`, fix });
    }
  }

  // The agent: wired to the stack, asked nothing (src/cli/agent-check.ts).
  out.push(...(await agentChecks(ctx, options)));

  return out;
}

const MARK: Record<Status, string> = { ok: "✔", warn: "▲", fail: "✖" };

/** The checks as text, one section after another. */
export function formatChecks(checks: Check[], color: boolean): string {
  const paint = (s: Status, text: string) => (!color ? text : `\x1b[${s === "ok" ? 32 : s === "warn" ? 33 : 31}m${text}\x1b[0m`);
  const dim = (text: string) => (color ? `\x1b[2m${text}\x1b[0m` : text);
  const lines: string[] = [];
  let section = "";
  for (const c of checks) {
    if (c.section !== section) {
      section = c.section;
      lines.push(lines.length ? `\n${section}` : section);
    }
    lines.push(`  ${paint(c.status, MARK[c.status])} ${c.label}${c.detail ? dim(`  ${c.detail}`) : ""}`);
    if (c.fix && c.status !== "ok") lines.push(`      ${dim("fix:")} ${c.fix}`);
  }
  const fails = checks.filter((c) => c.status === "fail").length;
  const warns = checks.filter((c) => c.status === "warn").length;
  lines.push("", fails ? paint("fail", `${fails} to fix${warns ? `, ${warns} to look at` : ""}.`) : warns ? paint("warn", `Ready, ${warns} to look at.`) : paint("ok", "Ready."));
  return lines.join("\n");
}
