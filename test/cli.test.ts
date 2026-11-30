// `otium init` and `doctor`, driven through their seams: a scripted prompter that
// answers each question in order (and checks it is the question expected) and a fake Mac
// (programs, Keychain, network, mailbox). Files are written to a scratch repository copy.

import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parse } from "yaml";

import type { MailSource } from "../src/accounts/mail.ts";
import { formatChecks, runChecks } from "../src/cli/checks.ts";
import { loadContext } from "../src/cli/context.ts";
import { EnvFile } from "../src/cli/envfile.ts";
import { runInit } from "../src/cli/init.ts";
import type { Prompter } from "../src/cli/prompter.ts";
import type { System } from "../src/cli/system.ts";
import { loadSearch } from "../src/discovery/search.ts";
import { Settings } from "../src/settings/store.ts";
import { Tracker } from "../src/tracker/tracker.ts";

const REPO = join(import.meta.dirname, "..");

type Answer = [RegExp, unknown];

/** Answers the wizard's questions in order; fails on a question it did not expect. */
function scripted(answers: Answer[]) {
  const asked: string[] = [];
  const notes: string[] = [];
  const logs: string[] = [];
  const placeholders: string[] = [];
  const next = (message: string) => {
    asked.push(message);
    const a = answers.shift();
    assert.ok(a, `unexpected question: ${message}`);
    assert.match(message, a[0], `expected a question matching ${a[0]}, got: ${message}`);
    return a[1];
  };
  const prompter: Prompter = {
    intro: () => {},
    outro: (m) => void logs.push(`outro: ${m}`),
    note: (m, t) => void notes.push(`${t ?? ""}: ${m}`),
    log: (k, m) => void logs.push(`${k}: ${m}`),
    step: () => {},
    section: () => {},
    text: async (o) => {
      if (o.placeholder) placeholders.push(`${o.message}: ${o.placeholder}`);
      const v = String(next(o.message));
      const error = v ? o.validate?.(v) : o.optional ? undefined : "Required.";
      assert.equal(error, undefined, `${o.message}: ${v} was refused: ${error}`);
      return v;
    },
    secret: async (o) => String(next(o.message)),
    select: async (o) => {
      const v = next(o.message) as string;
      assert.ok(o.options.some((x) => x.value === v), `${o.message}: no option ${v} in ${o.options.map((x) => x.value).join(", ")}`);
      return v as never;
    },
    multiselect: async (o) => {
      const v = next(o.message) as string[];
      for (const x of v) assert.ok(o.options.some((y) => y.value === x), `${o.message}: no option ${x} in ${o.options.map((y) => y.value).join(", ")}`);
      return v as never;
    },
    confirm: async (o) => Boolean(next(o.message)),
    spin: async (_m, work, done) => {
      const r = await work();
      logs.push(`spin: ${done(r)}`);
      return r;
    },
  };
  return { prompter, asked, notes, logs, placeholders, left: () => answers.length };
}

interface FakeOptions {
  missing?: string[];
  keychain?: Record<string, string>;
  mailFails?: string[];
}

/** A Mac with every tool, a Keychain in memory, a model endpoint and a mailbox. */
function fakeMac(home: string, o: FakeOptions = {}) {
  const keychain = new Map(Object.entries(o.keychain ?? {}));
  const ran: string[] = [];
  const signIns: string[] = [];
  const mailFails = [...(o.mailFails ?? [])];
  const missing = new Set(o.missing ?? []);
  mkdirSync(join(home, "Library/Caches/ms-playwright/chromium-1200"), { recursive: true });
  const system: System = {
    which: (c) => (missing.has(c) || c === "otium" ? null : `/usr/local/bin/${c}`),
    run: async (c, args) => {
      const line = [c, ...args].join(" ");
      ran.push(line);
      // The agent's own listings, which the free check reads: Hermes's profile is wired.
      if (line === "hermes -p otium mcp list") return { code: 0, stdout: "  pipeline    http://127.0.0.1:8930/mcp   all   ✓ enabled\n  playwright  http://127.0.0.1:8932/mcp   -4 excluded  ✓ enabled\n", stderr: "" };
      if (line === "hermes -p otium skills list") return { code: 0, stdout: "│ otium-run │ external │ local │ enabled │\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    interactive: async (c, args) => {
      ran.push([c, ...args].join(" "));
      // The launcher's schedule writes its launchd job; init reads it back on the next run.
      const sched = /^scripts\/otium\.sh schedule (\d\d):(\d\d) (dry|live)$/.exec(args.join(" "));
      if (sched) {
        mkdirSync(join(home, "Library/LaunchAgents"), { recursive: true });
        writeFileSync(
          join(home, "Library/LaunchAgents/dev.otium.nightly.plist"),
          `<key>Hour</key><integer>${Number(sched[1])}</integer><key>Minute</key><integer>${Number(sched[2])}</integer><string>nightly</string><string>${sched[3]}</string>`,
        );
      }
      if (args.join(" ") === "scripts/keychain-setup.sh vault") keychain.set("otium.vault", "AGE-SECRET-KEY-1FAKE");
      return 0;
    },
    exists: (p) => p.endsWith("Google Chrome.app") || existsSync(p),
    keychain: {
      has: async (s) => keychain.has(s),
      get: async (s) => keychain.get(s) ?? null,
      set: async (s, _l, v) => void keychain.set(s, v),
      remove: async (s) => void keychain.delete(s),
    },
    fetch: (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const auth = new Headers(init?.headers).get("authorization");
      if (auth !== "Bearer model-key") return new Response("no", { status: 401 });
      if (u === "https://llm.example.com/v1/models") return Response.json({ data: [{ id: "big" }, { id: "small" }, { id: "eyes" }] });
      if (u === "https://llm.example.com/v1/chat/completions") return Response.json({ choices: [{ message: { content: "OK" } }] });
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
    mailSource: (env): MailSource => ({
      find: async (q) => {
        signIns.push(`${env["AUTOPILOT_IMAP_USER"]}@${env["AUTOPILOT_IMAP_HOST"]} for ${q.to}`);
        const fail = mailFails.shift();
        if (fail) throw new Error(fail);
        return [];
      },
    }),
    home,
    user: "tester",
  };
  return { system, keychain, ran, signIns };
}

/** A scratch copy of the parts of the repository init reads. */
function scratchRepo() {
  const base = mkdtempSync(join(tmpdir(), "cli-"));
  const root = join(base, "repo");
  mkdirSync(join(root, "node_modules", "@modelcontextprotocol"), { recursive: true });
  cpSync(join(REPO, "examples"), join(root, "examples"), { recursive: true });
  cpSync(join(REPO, "search.yml"), join(root, "search.yml"));
  return { root, home: join(base, "home"), base };
}

const FIRST_RUN: Answer[] = [
  // Your agents
  [/Which agent runs your nights/, "hermes"],
  [/Which of your agents should get Otium/, []],
  // Your data folder
  [/Where should your profile/, "new"],
  [/Folder for your data/, "~/jobs-data"],
  // About you
  [/Full name/, "Mira Beispiel"],
  [/Country you live in/, "Germany"],
  [/City/, "Berlin"],
  [/Email/, "mira@example.org"],
  [/Phone/, "+49 170 1234567"],
  [/LinkedIn/, "https://www.linkedin.com/in/mira-b"],
  [/GitHub or portfolio/, ""],
  [/postal address, nationality and date of birth/, "now"],
  [/Street/, "Hauptstraße 5"],
  [/Postal code/, "10115"],
  [/Nationality/, "German"],
  [/Date of birth/, ""],
  // CV
  [/How do you want to fill them/, "self"],
  // What you are looking for
  [/Which kinds of jobs/, ["full_time", "werkstudent"]],
  [/Job titles or topics/, "Data Engineer, Backend"],
  [/The same in German/, "Dateningenieur"],
  [/Full-time, a year/, "60000 € a year"],
  [/Working student \(Werkstudent\), an hour/, "18 €/h"],
  // Mailbox
  [/Which mailbox/, "imap"],
  [/Which provider/, "gmail"],
  [/Your Gmail address/, "mira.b@gmail.com"],
  [/Address the agent signs up with/, "mira.b+jobs@gmail.com"],
  [/Paste the IMAP password/, "app-password"],
  // Model
  [/Endpoint base URL/, "https://llm.example.com/v1/"],
  [/Paste the model API key/, "model-key"],
  [/Main model/, "big"],
  [/Fallbacks/, ["small"]],
  [/Model for screenshots/, "eyes"],
  // Portal passwords
  [/Set the portal password now/, true],
  // Notifications and nightly runs
  [/Send a test notification/, true],
  [/Start a run by itself/, "yes"],
  [/Start time/, "22:30"],
  [/On which days/, "daily"],
  [/Which kind of run/, "dry"],
  // Finish
  [/Add the otium command to your PATH/, false],
  [/Start the services automatically/, false],
];

test("a first run sets up everything: data folder, profile, search, mailbox, model, vault and portal password", async () => {
  const { root, home } = scratchRepo();
  const mac = fakeMac(home);
  const p = scripted([...FIRST_RUN]);
  await runInit(loadContext(root, mac.system, {}), p.prompter, {});
  assert.equal(p.left(), 0);

  const data = join(home, "jobs-data");
  const env = readFileSync(join(root, "autopilot.env"), "utf8");
  assert.match(env, /^AUTOPILOT_DATA=~\/jobs-data$/m);
  // Only the folder the settings are found through stays in autopilot.env; the rest is in the settings.
  assert.doesNotMatch(env, /AUTOPILOT_(SEARCH|MAIL|IMAP|MODEL)/);
  assert.doesNotMatch(env, /app-password|model-key/, "no secret in autopilot.env");
  const settings = Settings.open(data);
  assert.deepEqual(settings.env(), {
    AUTOPILOT_MAIL: "imap",
    AUTOPILOT_IMAP_HOST: "imap.gmail.com",
    AUTOPILOT_IMAP_USER: "mira.b@gmail.com",
    AUTOPILOT_MODEL_API: "https://llm.example.com/v1",
    AUTOPILOT_MODEL_MODELS: "big,small",
    AUTOPILOT_MODEL_VISION_MODELS: "eyes",
  });
  assert.ok(!JSON.stringify(settings.list().map((x) => x.value)).match(/app-password|model-key/), "no secret in the settings");

  const profile = parse(readFileSync(join(data, "profile", "personal_profile.yml"), "utf8"));
  assert.equal(profile.personal.full_name, "Mira Beispiel");
  assert.equal(profile.personal.preferred_name, "Mira");
  assert.equal(profile.personal.location.display, "Berlin, Germany");
  assert.equal(profile.personal.links.linkedin.handle, "mira-b");
  assert.equal(profile.personal.links.github.url, "");
  assert.deepEqual(profile.application_details.address, { street: "Hauptstraße 5", postal_code: "10115", city: "Berlin", country: "Germany" });
  assert.equal(profile.application_details.salary_expectation.internship, "");
  assert.equal(profile.logistics.current_location, "Berlin");
  assert.match(readFileSync(join(data, "profile", "personal_profile.yml"), "utf8"), /^# The user's profile/m, "comments are kept");

  assert.equal(settings.get("pipeline.accounts.address"), "mira.b+jobs@gmail.com");
  assert.ok(!existsSync(join(data, "applications", "ExampleCorp_WerkstudentAI")), "the example application is not copied");
  assert.ok(!existsSync(join(data, "applications", "tracker.yml")), "the example tracker.yml is not copied");
  assert.deepEqual(Tracker.use(data, (t) => t.list({ all: true })), [], "the tracker starts empty");
  assert.deepEqual([settings.get("search.titles.en"), settings.get("search.titles.de")], [["Data Engineer", "Backend"], ["Dateningenieur"]]);
  assert.equal(loadSearch(settings).parallelBoards, 4, "the rest of the search settings is kept");

  assert.equal(mac.keychain.get("otium.imap"), "app-password");
  assert.equal(mac.keychain.get("otium.model"), "model-key");
  assert.equal(mac.keychain.get("otium.vault"), "AGE-SECRET-KEY-1FAKE");
  assert.deepEqual(mac.signIns.slice(0, 1), ["mira.b@gmail.com@imap.gmail.com for mira.b+jobs@gmail.com"]);
  assert.deepEqual(mac.ran.filter((c) => !c.startsWith("terminal-notifier")), [
    "bash scripts/keychain-setup.sh vault",
    "bash scripts/otium.sh vault set-default --email mira.b+jobs@gmail.com",
    "bash scripts/otium.sh schedule 22:30 dry",
    // The free check at the end of init reads the agent's own listings, and asks it nothing.
    "hermes -p otium mcp list",
    "hermes -p otium skills list",
  ]);
  assert.ok(mac.ran.some((c) => c.startsWith("terminal-notifier -title Otium")), "a test notification was sent");
  assert.ok(p.logs.includes("outro: Setup done."), p.logs.join("\n"));
});

test("outside Germany: no working-student or German questions, local currency and dial code, and a note that discovery searches Germany", async () => {
  const { root, home } = scratchRepo();
  const mac = fakeMac(home);
  await runInit(loadContext(root, mac.system, {}), scripted([[/Where should your profile/, "new"], [/Folder for your data/, "~/d"]]).prompter, {}, "data");
  const you = scripted([
    [/Full name/, "Arjun Rao"],
    [/Country you live in/, "India"],
    [/City/, "Pune"],
    [/Email/, "arjun@example.org"],
    [/Phone/, "+91 98000 00000"],
    [/LinkedIn/, ""],
    [/GitHub or portfolio/, ""],
    [/postal address, nationality and date of birth/, "skip"],
  ]);
  await runInit(loadContext(root, mac.system, {}), you.prompter, {}, "you");
  assert.equal(you.left(), 0);
  assert.ok(you.notes.some((n) => /^Heads up: .*searches Germany today[\s\S]*Jobs in India are not found yet/.test(n)), you.notes.join("\n"));
  assert.ok(you.placeholders.includes("Phone: +91 ..."));
  const look = scripted([
    [/Which kinds of jobs/, ["full_time"]],
    [/Job titles or topics/, "Backend Engineer"],
    [/Full-time, a year/, ""],
  ]);
  await runInit(loadContext(root, mac.system, {}), look.prompter, {}, "search");
  assert.equal(look.left(), 0, "no German titles asked");
  assert.ok(look.placeholders.includes("Full-time, a year: ₹60000"));
  const ctx = loadContext(root, mac.system, {});
  const profile = parse(readFileSync(ctx.paths.profilePath, "utf8"));
  assert.deepEqual(profile.application_details.address, { street: "", postal_code: "", city: "Pune", country: "India" }, "nothing of the example person is left");
  assert.equal(profile.application_details.nationality, "");
  assert.deepEqual(profile.application_details.salary_expectation, { werkstudent: "", internship: "", full_time: "" });
  const settings = Settings.open(ctx.paths.dataDir);
  assert.deepEqual([settings.get("search.titles.en"), settings.get("search.titles.de")], [["Backend Engineer"], []]);
});

test("a second run keeps every answer when the user keeps them", async () => {
  const { root, home } = scratchRepo();
  const mac = fakeMac(home);
  await runInit(loadContext(root, mac.system, {}), scripted([...FIRST_RUN]).prompter, {});
  const envBefore = readFileSync(join(root, "autopilot.env"), "utf8");
  const p = scripted([
    [/Which agent runs your nights/, "hermes"],
    [/Which of your agents should get Otium/, []],
    [/Your data is in ~\/jobs-data/, "keep"],
    [/Your details are set \(Mira Beispiel, Berlin, Germany/, "keep"],
    [/How do you want to fill them/, "later"],
    [/You look for Data Engineer, Backend; salary: full-time 60000 € a year, working student/, "keep"],
    [/Which mailbox/, "imap"],
    [/Which provider/, "gmail"],
    [/Your Gmail address/, "mira.b@gmail.com"],
    [/Address the agent signs up with/, "mira.b+jobs@gmail.com"],
    [/Keep the IMAP password/, true],
    [/Endpoint base URL/, "https://llm.example.com/v1"],
    [/Keep the model API key/, true],
    [/Main model/, "big"],
    [/Fallbacks/, ["small"]],
    [/Model for screenshots/, "eyes"],
    [/Set the portal password now/, false],
    [/Send a test notification/, false],
    [/A dry run starts every day at 22:30/, "keep"],
    [/Add the otium command/, false],
    [/Start the services automatically/, false],
  ]);
  await runInit(loadContext(root, mac.system, {}), p.prompter, {});
  assert.equal(p.left(), 0);
  assert.equal(readFileSync(join(root, "autopilot.env"), "utf8"), envBefore);
});

test("a refused IMAP password is asked again, and only the new one is kept", async () => {
  const { root, home } = scratchRepo();
  const mac = fakeMac(home, { mailFails: ["the server refused the user name or password (Gmail needs an app password)."] });
  const ctx = loadContext(root, mac.system, {});
  await runInit(ctx, scripted([[/Where should your profile/, "new"], [/Folder for your data/, "~/d"]]).prompter, {}, "data");
  const p = scripted([
    [/Which mailbox/, "imap"],
    [/Which provider/, "gmail"],
    [/Your Gmail address/, "me@gmail.com"],
    [/Address the agent signs up with/, "me+jobs@gmail.com"],
    [/Paste the IMAP password/, "account-password"],
    [/What now/, "again"],
    [/Paste the IMAP password/, "app-password"],
  ]);
  await runInit(loadContext(root, mac.system, {}), p.prompter, {}, "mail");
  assert.equal(p.left(), 0);
  assert.equal(mac.keychain.get("otium.imap"), "app-password");
  assert.ok(p.logs.some((l) => /Gmail needs an app password/.test(l)));
  assert.ok(p.notes.some((n) => /apppasswords/.test(n)), "the app password page is shown");
});

test("no mailbox: the account address is cleared and doctor warns that no portal accounts are made", async () => {
  const { root, home } = scratchRepo();
  const mac = fakeMac(home);
  await runInit(loadContext(root, mac.system, {}), scripted([[/Where should your profile/, "new"], [/Folder for your data/, "~/d"]]).prompter, {}, "data");
  await runInit(loadContext(root, mac.system, {}), scripted([[/Which mailbox/, "none"], [/Without a mailbox/, true]]).prompter, {}, "mail");
  const ctx = loadContext(root, mac.system, {});
  assert.equal(Settings.open(ctx.paths.dataDir).get("pipeline.accounts.address"), "");
  assert.equal(ctx.env["AUTOPILOT_MAIL"], "none");
  const checks = await runChecks(ctx, { online: false });
  assert.deepEqual(checks.find((c) => c.section === "Mailbox")?.status, "warn");
});

test("doctor on a fresh clone lists what is missing, each with its fix, and never a secret", async () => {
  const { root, home } = scratchRepo();
  const mac = fakeMac(home, { missing: ["hermes", "pdftotext", "terminal-notifier"], keychain: { "otium.model": "model-key" } });
  writeFileSync(join(root, "autopilot.env"), "AUTOPILOT_LISA_API=https://llm.example.com/v1\nAUTOPILOT_LISA_MODELS=big,gone\n");
  const checks = await runChecks(loadContext(root, mac.system, {}), { online: true });
  const by = (label: string) => checks.find((c) => c.label === label);
  assert.equal(by("Hermes Agent")?.status, "fail");
  assert.match(by("Hermes Agent")?.fix ?? "", /install\.sh/);
  assert.equal(by("poppler (pdftotext)")?.fix, "brew install poppler");
  assert.equal(by("terminal-notifier")?.status, "warn");
  assert.equal(by("User data directory")?.status, "fail");
  assert.equal(by("Vault key")?.status, "fail");
  assert.equal(by("Models")?.status, "warn");
  assert.match(by("Models")?.detail ?? "", /gone/);
  assert.equal(by("Answer")?.status, "ok");
  const text = formatChecks(checks, false);
  assert.match(text, /✖ Hermes Agent/);
  assert.match(text, /fix: brew install poppler/);
  assert.match(text, /to fix/);
  assert.doesNotMatch(text, /model-key/);
});

test("autopilot.env keeps its comments: a key is replaced, a commented one is filled in, unset comments it out", () => {
  const dir = mkdtempSync(join(tmpdir(), "env-"));
  const path = join(dir, "autopilot.env");
  writeFileSync(path, "# mine\nAUTOPILOT_DATA=~/a\n# AUTOPILOT_IMAP_PORT=993\nAUTOPILOT_MAIL=imap\n");
  const env = new EnvFile(path);
  env.set("AUTOPILOT_DATA", "~/b");
  env.set("AUTOPILOT_IMAP_PORT", "143");
  env.set("AUTOPILOT_LISA_API", "https://x");
  env.unset("AUTOPILOT_MAIL");
  env.save();
  assert.equal(readFileSync(path, "utf8"), "# mine\nAUTOPILOT_DATA=~/b\nAUTOPILOT_IMAP_PORT=143\n# AUTOPILOT_MAIL=imap\nAUTOPILOT_LISA_API=https://x\n");
  assert.throws(() => env.set("X", "a\nb"));
  const fresh = new EnvFile(join(dir, "new.env"));
  fresh.set("AUTOPILOT_DATA", "~/c");
  fresh.save();
  assert.match(readFileSync(join(dir, "new.env"), "utf8"), /^# Settings for scripts\/otium.sh[\s\S]*\nAUTOPILOT_DATA=~\/c\n$/);
});

test("doctor lists each job board with what the login preflight last found", async () => {
  const { root, home } = scratchRepo();
  const mac = fakeMac(home);
  writeFileSync(join(root, "search.yml"), "job_boards:\n  sites: [linkedin, xing, stepstone]\n  keywords: [KI]\n");
  mkdirSync(join(root, "user"), { recursive: true });
  mkdirSync(join(root, "runs"), { recursive: true });
  const now = Date.now();
  const at = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
  writeFileSync(join(root, "runs", "board-sessions.json"), JSON.stringify({ linkedin: { status: "logged-in", checkedAt: at(2) }, xing: { status: "logged-out", checkedAt: at(3) } }));
  const boards = (await runChecks(loadContext(root, mac.system, {}), { online: false })).filter((c) => c.section === "Job boards");
  assert.deepEqual(boards.map((c) => [c.label, c.status]), [["linkedin", "ok"], ["xing", "warn"], ["stepstone", "warn"]]);
  assert.match(boards[0]?.detail ?? "", /signed in, checked 2 h ago/);
  assert.match(boards[1]?.detail ?? "", /signed out 3 h ago: the run leaves it alone/);
  assert.equal(boards[2]?.detail, "never checked");
  assert.ok(boards.every((c) => c.status === "ok" || c.fix === "otium login"));
  // A result older than a night can rely on is only a reminder.
  writeFileSync(join(root, "runs", "board-sessions.json"), JSON.stringify({ linkedin: { status: "logged-in", checkedAt: at(100) } }));
  const old = (await runChecks(loadContext(root, mac.system, {}), { online: false })).find((c) => c.section === "Job boards" && c.label === "linkedin");
  assert.equal(old?.status, "warn");
  assert.match(old?.detail ?? "", /check again before a night/);
});

test("the agents step saves the night agent, skips the model step for a non-Hermes agent, and installs into the agents the user picks with their own commands", async () => {
  const { root, home } = scratchRepo();
  const mac = fakeMac(home);
  const p = scripted([
    [/Which agent runs your nights/, "claude"],
    [/Model for Claude Code/, "sonnet"],
    [/Reasoning effort for Claude Code/, "high"],
    [/Which of your agents should get Otium/, ["claude", "codex"]],
    [/Where should Claude Code get it/, "project"],
    [/Project folder for Claude Code/, "/work/proj"],
    [/Where should Codex get it/, "user"],
  ]);
  const ctx = loadContext(root, mac.system, {});
  await runInit(ctx, p.prompter, {}, "agents");
  assert.equal(p.left(), 0);
  assert.match(readFileSync(join(root, "autopilot.env"), "utf8"), /^AUTOPILOT_AGENT=claude$/m);
  assert.match(readFileSync(join(root, "autopilot.env"), "utf8"), /^AUTOPILOT_AGENT_MODEL=sonnet$/m);
  assert.match(readFileSync(join(root, "autopilot.env"), "utf8"), /^AUTOPILOT_AGENT_EFFORT=high$/m);
  assert.ok(mac.ran.some((l) => l === "claude plugin install otium@otium --scope project"), mac.ran.join("\n"));
  assert.ok(mac.ran.includes("codex mcp add otium --url http://127.0.0.1:8930/mcp"));
  assert.ok(p.notes.some((n) => /Using your own agent[\s\S]*Start tonight's dry run/.test(n)));
  assert.ok(existsSync(join(home, ".agents", "skills", "otium-run", "SKILL.md")));
  // The model step is not needed for Claude Code.
  const model = scripted([]);
  await runInit(loadContext(root, mac.system, {}), model.prompter, {}, "model");
  assert.ok(model.logs.some((l) => /Not needed: Claude Code uses the model of your own account/.test(l)));
});

test("choosing my own agent changes nothing in the settings and still explains how to start a night from it", async () => {
  const { root, home } = scratchRepo();
  const mac = fakeMac(home);
  const p = scripted([[/Which agent runs your nights/, "own"], [/Which of your agents should get Otium/, []]]);
  await runInit(loadContext(root, mac.system, {}), p.prompter, {}, "agents");
  assert.doesNotMatch(existsSync(join(root, "autopilot.env")) ? readFileSync(join(root, "autopilot.env"), "utf8") : "", /AUTOPILOT_AGENT/);
  assert.ok(p.notes.some((n) => /Using your own agent/.test(n)));
});

test("otium init cv-tools sets up only the by-hand tools: data, details, skills for the chosen agents, and nothing of Hermes, mail, model or the vault", async () => {
  const { root, home } = scratchRepo();
  const mac = fakeMac(home, { missing: ["hermes", "age"] });
  const answers: Answer[] = [
    ...FIRST_RUN.filter(([q]) => /Where should your profile|Folder for your data|Full name|Country you live in|City|Email|Phone|LinkedIn|GitHub or portfolio|postal address|Street|Postal code|Nationality|Date of birth|How do you want to fill them/.test(q.source)),
    [/Which agents should get the apply, tracker and sync-profile skills/, ["claude", "agents"]],
  ];
  const p = scripted(answers);
  await runInit(loadContext(root, mac.system, {}), p.prompter, {}, "cv-tools");
  assert.equal(p.left(), 0);
  assert.ok(p.logs.includes("outro: CV tools ready."), p.logs.join("\n"));
  assert.ok(existsSync(join(home, "jobs-data", "profile", "personal_profile.yml")));
  for (const dir of [".claude", ".agents"]) {
    for (const skill of ["otium-apply", "otium-tracker", "otium-sync-profile"]) assert.ok(existsSync(join(home, dir, "skills", skill, "SKILL.md")), `${dir}/${skill}`);
  }
  assert.ok(existsSync(join(home, ".claude", "skills", "otium-apply", "references", "library.md")));
  const env = readFileSync(join(root, "autopilot.env"), "utf8");
  assert.doesNotMatch(env, /AUTOPILOT_MAIL|AUTOPILOT_IMAP|AUTOPILOT_LISA/);
  assert.deepEqual(mac.ran, [], "nothing was installed or started");
  assert.deepEqual([...mac.keychain.keys()], [], "no secret was asked for");
});
