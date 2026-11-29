// `otium init`: the guided setup. It walks through every step a new user needs,
// in order, and can be run again at any time: each step shows what is set and offers to
// keep it. `otium init <step>` runs one step. Every answer is saved as soon as its
// step ends, so a cancelled run keeps what was done.
//
// Secrets (the model key, the mailbox password, the vault key, the portal password) go to
// the macOS Keychain or the vault, never to a file and never to the screen.

import { readSchedule } from "../review/control.ts";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";

import { installCvSkills, SKILLS_HOMES, skillsFolder, type SkillsHome } from "../agents/cv-skills.ts";
import { stepAgents } from "./init-agents.ts";
import { formatChecks, HERMES_INSTALL, runChecks, TOOLS } from "./checks.ts";
import { type Context, mailProvider, type MailProviderName, refresh } from "./context.ts";
import { expandHome, homePath } from "./envfile.ts";
import { contextWarning, isLocalEndpoint, listModels, localContext, mailboxSignIn, mailflareKey, pingModel } from "./probes.ts";
import type { Choice, Prompter } from "./prompter.ts";
import { modelEnv, modelNames } from "../config/model-env.ts";
import { Tracker } from "../tracker/tracker.ts";
import { SERVICES } from "./system.ts";
import { EXAMPLE_ACCOUNT, EXAMPLE_NAME, YamlFile } from "./yamlfile.ts";

export const STEPS = ["tools", "agents", "data", "you", "cv", "search", "mail", "model", "passwords", "nights", "finish"] as const;
export type StepId = (typeof STEPS)[number];

const TITLES: Record<StepId, string> = {
  tools: "Tools",
  agents: "Your agents",
  data: "Your data folder",
  you: "About you",
  cv: "Your CV, experience and stories",
  search: "What you are looking for",
  mail: "Mailbox for portal accounts",
  model: "Model endpoint",
  passwords: "Portal passwords",
  nights: "Notifications and nightly runs",
  finish: "Finish",
};

interface Wizard {
  ctx: Context;
  p: Prompter;
  processEnv: Record<string, string | undefined>;
}

/** `otium init cv-tools`: only what the by-hand CV tools need (#137), no Hermes, browser, vault or model. */
export const CV_TOOLS = "cv-tools";

export async function runInit(ctx: Context, p: Prompter, processEnv: Record<string, string | undefined>, only?: StepId | typeof CV_TOOLS): Promise<Context> {
  const w: Wizard = { ctx, p, processEnv };
  if (only === CV_TOOLS) return runCvTools(w);
  p.intro(only ? `otium setup: ${TITLES[only].toLowerCase()}` : "otium setup");
  if (!only) {
    p.note(
      [
        "This sets up everything a night needs, in about ten minutes:",
        "tools, your data, your mailbox, the model and your portal password.",
        "",
        "Run it again at any time: each step shows what is set and offers to keep it.",
        "Secrets go to the macOS Keychain, never to a file.",
        "Nothing is applied for until you start a run, and the first one is a dry run.",
      ].join("\n"),
      "Welcome",
    );
  }
  for (const id of only ? [only] : STEPS) {
    p.step(TITLES[id]);
    await STEP[id](w);
    w.ctx = refresh(w.ctx, processEnv);
  }
  return w.ctx;
}

async function runCvTools(w: Wizard): Promise<Context> {
  const { p, processEnv } = w;
  p.intro("otium setup: CV tools only");
  p.note(
    [
      "This sets up the CV tools for working by hand: your data folder, your details and facts,",
      "Chromium and poppler for the PDFs, and skills for your own agent. No Hermes, browser,",
      "vault or model is needed. Run `otium init` later to add the overnight autopilot.",
    ].join("\n"),
    "Welcome",
  );
  const steps: [string, (w: Wizard) => Promise<void>][] = [
    [TITLES.tools, (x) => stepTools(x, CV_TOOLS_PROGRAMS)],
    [TITLES.data, stepData],
    [TITLES.you, stepYou],
    [TITLES.cv, stepCv],
    ["Skills for your agent", stepCvSkills],
  ];
  for (const [title, step] of steps) {
    p.step(title);
    await step(w);
    w.ctx = refresh(w.ctx, processEnv);
  }
  const cmd = w.ctx.system.which("otium") ? "otium" : "./otium";
  p.note(
    [
      `${cmd} cv fit|select|check-truth|build|ats-check applications/{Company}_{Role}`,
      `${cmd} tracker list`,
      "Or open your agent and say: \"Apply to this job: <link or text>\" (the otium-apply skill).",
    ].join("\n"),
    "Next",
  );
  p.outro("CV tools ready.");
  return w.ctx;
}

const CV_TOOLS_PROGRAMS = ["chromium", "poppler"];

/** Copies the by-hand skills into the skills folders of the agents the user picks. */
async function stepCvSkills(w: Wizard): Promise<void> {
  const { ctx, p } = w;
  const claude = ctx.system.which("claude") !== null;
  const chosen = await p.multiselect<SkillsHome>({
    message: "Which agents should get the apply, tracker and sync-profile skills?",
    options: (Object.keys(SKILLS_HOMES) as SkillsHome[]).map((k) => ({ value: k, label: SKILLS_HOMES[k].label, hint: shown(w, skillsFolder(k, ctx.system.home)) })),
    initial: claude ? ["claude"] : ["agents"],
  });
  for (const k of chosen) {
    const target = skillsFolder(k, ctx.system.home);
    p.log("success", `${installCvSkills(target).join(", ")} in ${shown(w, target)}`);
  }
  if (chosen.length === 0) p.log("info", "Skipped: `otium skills install` adds them later.");
}

const STEP: Record<StepId, (w: Wizard) => Promise<void>> = {
  tools: stepTools,
  agents: (w) => stepAgents({ ...w, save: (v) => saveEnv(w, v) }),
  data: stepData,
  you: stepYou,
  cv: stepCv,
  search: stepSearch,
  mail: stepMail,
  model: stepModel,
  passwords: stepPasswords,
  nights: stepNights,
  finish: stepFinish,
};

function saveEnv(w: Wizard, values: Record<string, string | null>): void {
  for (const [k, v] of Object.entries(values)) v === null ? w.ctx.envFile.unset(k) : w.ctx.envFile.set(k, v);
  w.ctx.envFile.save();
  w.ctx = refresh(w.ctx, w.processEnv);
}

// --- 1. Tools ----------------------------------------------------------------------------

async function stepTools(w: Wizard, only?: string[]): Promise<void> {
  const { ctx, p } = w;
  const wanted = only ? TOOLS.filter((t) => only.includes(t.id)) : TOOLS;
  const missing = wanted.filter((t) => !t.present(ctx));
  if (!missing.length) {
    p.log("success", `All tools are installed: ${wanted.map((t) => t.label).join(", ")}.`);
    return;
  }
  p.note(missing.map((t) => `${t.label}: ${t.why}${t.missing === "warn" ? " (optional)" : ""}`).join("\n"), "Missing");
  const brew = ctx.system.which("brew");
  const formulas = missing.filter((t) => t.brew && !t.brew.startsWith("--cask")).map((t) => t.brew as string);
  const casks = missing.filter((t) => t.brew?.startsWith("--cask")).map((t) => (t.brew as string).replace("--cask ", ""));
  if ((formulas.length || casks.length) && !brew) {
    p.log("warn", "Homebrew installs the rest. Get it from https://brew.sh, then run `otium init tools`.");
  }
  if (brew && formulas.length && (await p.confirm({ message: `Install ${formulas.join(", ")} with Homebrew now?` }))) {
    await install(w, "brew", ["install", ...formulas]);
  }
  if (brew && casks.length && (await p.confirm({ message: `Install ${casks.join(", ")} with Homebrew now?` }))) {
    await install(w, "brew", ["install", "--cask", ...casks]);
  }
  if (missing.some((t) => t.id === "chromium") && (await p.confirm({ message: "Download Chromium for printing PDFs now (about 150 MB)?" }))) {
    await install(w, "npx", ["playwright", "install", "chromium"]);
  }
  if (missing.some((t) => t.id === "hermes")) {
    p.note(`Hermes Agent runs unattended nights (recommended; Claude Code, Codex or your own agent also work, see the next step). Its installer:\n${HERMES_INSTALL}\nSee https://github.com/NousResearch/hermes-agent`, "Hermes Agent");
    if (await p.confirm({ message: "Run the Hermes installer now?" })) await install(w, "bash", ["-c", HERMES_INSTALL]);
  }
  const still = wanted.filter((t) => !t.present(ctx));
  if (still.length) p.log("warn", `Still missing: ${still.map((t) => `${t.label} (${t.fix})`).join(", ")}. Setup goes on; \`otium doctor\` checks again.`);
  else p.log("success", "All tools are installed.");
}

async function install(w: Wizard, command: string, args: string[]): Promise<void> {
  w.p.log("info", `$ ${command} ${args.join(" ")}`);
  const code = await w.ctx.system.interactive(command, args, { cwd: w.ctx.root });
  if (code !== 0) w.p.log("error", `${command} exited with ${code}.`);
}

// --- 2. Data folder ----------------------------------------------------------------------

const EXAMPLE_DIR = "examples/user-data";
const EXAMPLE_APPLICATION = "applications/ExampleCorp_WerkstudentAI";

async function stepData(w: Wizard): Promise<void> {
  const { ctx, p } = w;
  const current = ctx.paths.dataDir;
  if (existsSync(join(current, "profile", "personal_profile.yml"))) {
    const keep = await p.select({
      message: `Your data is in ${shown(w, current)}.`,
      options: [
        { value: "keep", label: "Keep it" },
        { value: "other", label: "Use another folder" },
      ],
    });
    if (keep === "keep") return;
  }
  const how = await p.select({
    message: "Where should your profile, CV text and applications live?",
    options: [
      { value: "new", label: "Make a new folder", hint: "starts from the example person, which you then replace" },
      { value: "existing", label: "Use a folder I already have", hint: "the same layout as examples/user-data" },
    ],
  });
  const suggestion = homePath(join(ctx.root, "user"), ctx.system.home);
  const dir = absolute(w, await p.text({
    message: how === "new" ? "Folder for your data" : "Your data folder",
    initial: how === "new" ? suggestion : undefined,
    placeholder: suggestion,
    validate: (v) => {
      const abs = absolute(w, v);
      if (how === "existing" && !existsSync(join(abs, "profile", "personal_profile.yml"))) return "No profile/personal_profile.yml there.";
      if (how === "new" && existsSync(abs) && readdirSync(abs).length > 0) return "That folder is not empty: pick a new one, or use it as an existing folder.";
      return undefined;
    },
  }));
  if (/^\/Users\/[^/]+\/(Desktop|Documents|Downloads)(\/|$)/.test(dir)) {
    p.log("warn", "macOS keeps launchd jobs out of Desktop, Documents and Downloads, so the automatic start cannot read this folder.");
  }
  if (how === "new") {
    cpSync(join(ctx.root, EXAMPLE_DIR), dir, { recursive: true });
    rmSync(join(dir, EXAMPLE_APPLICATION), { recursive: true, force: true });
    rmSync(join(dir, "applications", "tracker.yml"), { force: true });
    Tracker.use(dir, () => undefined);
    p.log("success", `Made ${shown(w, dir)} from the example. The next steps replace the example person with you.`);
  }
  const insideRepo = !relative(ctx.root, dir).startsWith("..");
  if (insideRepo && relative(ctx.root, dir) !== "user") p.log("warn", "This folder is inside the repository: check that git ignores it.");
  saveEnv(w, { AUTOPILOT_DATA: homePath(dir, ctx.system.home) });
}

function absolute(w: Wizard, path: string): string {
  const expanded = expandHome(path.trim(), w.ctx.system.home);
  return isAbsolute(expanded) ? expanded : resolve(w.ctx.root, expanded);
}

function shown(w: Wizard, path: string): string {
  return homePath(path, w.ctx.system.home);
}

// --- 3. About you ------------------------------------------------------------------------

interface Region {
  currency: string;
  dial: string;
  /** Germany, Austria or Switzerland: working-student jobs and German titles apply. */
  dach: boolean;
}

const REGIONS: Record<string, Region> = {
  germany: { currency: "€", dial: "+49", dach: true },
  austria: { currency: "€", dial: "+43", dach: true },
  switzerland: { currency: "CHF", dial: "+41", dach: true },
  france: { currency: "€", dial: "+33", dach: false },
  netherlands: { currency: "€", dial: "+31", dach: false },
  belgium: { currency: "€", dial: "+32", dach: false },
  spain: { currency: "€", dial: "+34", dach: false },
  italy: { currency: "€", dial: "+39", dach: false },
  portugal: { currency: "€", dial: "+351", dach: false },
  ireland: { currency: "€", dial: "+353", dach: false },
  "united kingdom": { currency: "£", dial: "+44", dach: false },
  uk: { currency: "£", dial: "+44", dach: false },
  "united states": { currency: "$", dial: "+1", dach: false },
  usa: { currency: "$", dial: "+1", dach: false },
  canada: { currency: "CA$", dial: "+1", dach: false },
  india: { currency: "₹", dial: "+91", dach: false },
  australia: { currency: "A$", dial: "+61", dach: false },
};

/** Where job discovery searches today (src/discovery/filters.ts). */
const DISCOVERY_COUNTRIES = ["germany"];

export function region(country: string): Region {
  return REGIONS[country.trim().toLowerCase()] ?? { currency: "", dial: "+", dach: false };
}

function money(r: Region, amount: string): string {
  if (!r.currency) return amount;
  return r.currency === "€" || r.currency === "CHF" ? `${amount} ${r.currency}` : `${r.currency}${amount}`;
}

async function stepYou(w: Wizard): Promise<void> {
  const { ctx, p } = w;
  if (!existsSync(ctx.paths.profilePath)) {
    p.log("error", `No profile at ${shown(w, ctx.paths.profilePath)}: run \`otium init data\` first.`);
    return;
  }
  const profile = new YamlFile(ctx.paths.profilePath);
  const isExample = profile.str(["personal", "full_name"]) === EXAMPLE_NAME;
  if (!isExample) {
    const keep = await p.select({
      message: `Your details are set (${profile.str(["personal", "full_name"])}, ${profile.str(["personal", "location", "display"])}, ${profile.str(["personal", "email"])}).`,
      options: [
        { value: "keep", label: "Keep them" },
        { value: "edit", label: "Go through them again" },
      ],
    });
    if (keep === "keep") return;
  }
  const was = (path: string[]) => (isExample ? "" : profile.str(path));
  const ask = async (path: string[], message: string, o: { optional?: boolean; placeholder?: string; validate?: (v: string) => string | undefined } = {}) => {
    const value = await p.text({ message, initial: was(path) || undefined, placeholder: o.placeholder, optional: o.optional, validate: o.validate });
    profile.set(path, value);
    return value;
  };
  if (isExample) {
    // Nothing of the example person may stay behind in a field the user skips.
    profile.set(["application_details", "address", "street"], "");
    profile.set(["application_details", "address", "postal_code"], "");
    profile.set(["application_details", "nationality"], "");
    profile.set(["application_details", "date_of_birth"], "");
    profile.set(["application_details", "salutation"], { en: "", de: "" });
    for (const k of ["werkstudent", "internship", "full_time"]) profile.set(["application_details", "salary_expectation", k], "");
    profile.set(["personal", "links", "linkedin"], { handle: "", url: "" });
    profile.set(["personal", "links", "github"], { handle: "", url: "" });
    profile.set(["personal", "links", "portfolio"], "");
  }

  p.section("You");
  const name = await ask(["personal", "full_name"], "Full name");
  profile.set(["personal", "preferred_name"], was(["personal", "preferred_name"]) || name.split(/\s+/)[0]);
  const country = await ask(["application_details", "address", "country"], "Country you live in", { placeholder: "Germany, India, United Kingdom, ..." });
  const city = await ask(["personal", "location", "city"], "City");
  profile.set(["personal", "location", "display"], `${city}, ${country}`);
  profile.set(["personal", "location", "display_de"], city);
  profile.set(["application_details", "address", "city"], city);
  profile.set(["logistics", "current_location"], city);
  if (!DISCOVERY_COUNTRIES.includes(country.trim().toLowerCase())) {
    p.note(
      `Job discovery searches Germany today, plus remote roles open to Europe.\nJobs in ${country} are not found yet; tailoring and applying work the same anywhere.`,
      "Heads up",
    );
  }
  const r = region(country);

  p.section("How employers reach you");
  await ask(["personal", "email"], "Email", { validate: email });
  await ask(["personal", "phone", "display"], "Phone", { placeholder: `${r.dial} ...` });
  const link = async (key: string, message: string, placeholder: string) => {
    const url = await p.text({ message, initial: was(["personal", "links", key, "url"]) || undefined, placeholder, optional: true });
    profile.set(["personal", "links", key], { handle: url ? (url.replace(/\/+$/, "").split("/").pop() ?? "") : "", url });
  };
  await link("linkedin", "LinkedIn (optional)", "https://www.linkedin.com/in/you");
  await link("github", "GitHub or portfolio (optional)", "https://github.com/you");

  p.section("Application forms");
  const forms = await p.select({
    message: "Some forms also ask for your postal address, nationality and date of birth.",
    options: [
      { value: "now", label: "Fill them in now", hint: "used only on forms, never on your CV" },
      { value: "skip", label: "Skip", hint: "the agent leaves those fields for you" },
    ],
  });
  if (forms === "now") {
    await ask(["application_details", "address", "street"], "Street and number", { optional: true });
    await ask(["application_details", "address", "postal_code"], "Postal code", { optional: true });
    await ask(["application_details", "nationality"], "Nationality", { optional: true });
    await ask(["application_details", "date_of_birth"], "Date of birth (YYYY-MM-DD)", {
      optional: true,
      validate: (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? undefined : "Use YYYY-MM-DD."),
    });
  }
  profile.save();
  p.log("success", `Saved to ${shown(w, ctx.paths.profilePath)}.`);
}

function email(v: string): string | undefined {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? undefined : "Not an email address.";
}

// --- 4. CV, experience and stories ---------------------------------------------------------

const AGENTS: { command: string; label: string; args: (prompt: string) => string[] | null }[] = [
  { command: "claude", label: "Claude Code", args: (prompt) => [prompt] },
  { command: "codex", label: "Codex", args: (prompt) => [prompt] },
  { command: "agy", label: "Antigravity CLI", args: (prompt) => ["-i", prompt] },
  { command: "hermes", label: "Hermes Agent", args: () => null },
  { command: "opencode", label: "OpenCode", args: () => null },
];

async function stepCv(w: Wizard): Promise<void> {
  const { ctx, p } = w;
  if (!existsSync(ctx.paths.profilePath)) return;
  const profile = new YamlFile(ctx.paths.profilePath);
  const stillExample = String(profile.get(["education", 0, "institution"]) ?? "").startsWith("Example ") ||
    existsSync(join(ctx.paths.dataDir, "stories", "northwind.yml"));
  if (!stillExample) {
    p.log("success", "Your experience and stories are in place.");
    return;
  }
  p.note(
    [
      "Your education, experience, stories and approved CV text are still the example person's.",
      "An AI agent can read your CV, interview you, and write them, showing you each file first.",
      "Or edit the files yourself: examples/user-data/README.md explains each one.",
    ].join("\n"),
    "Your CV",
  );
  const found = AGENTS.filter((a) => ctx.system.which(a.command));
  const choice = await p.select<string>({
    message: "How do you want to fill them?",
    options: [
      ...found.map((a) => ({ value: a.command, label: `Interview with ${a.label}`, hint: "reads your CV first" })),
      { value: "self", label: "I'll edit the files myself" },
      { value: "later", label: "Later" },
    ],
  });
  if (choice === "self") {
    p.note(`Edit the files in ${shown(w, ctx.paths.dataDir)}: profile/, stories/, library/, config/selection.yml and answers.yml.\nDelete stories/*.yml and library/bullets/*.yml of the example first.`, "By hand");
    return;
  }
  if (choice === "later") {
    p.log("warn", "Until then every CV would describe the example person: `otium doctor` reminds you.");
    return;
  }
  const cv = await p.text({
    message: "Your CV file (PDF, Word or Markdown); drag it into the terminal",
    optional: true,
    validate: (v) => (existsSync(absolute(w, unquote(v))) ? undefined : "No such file."),
  });
  let cvPath = "";
  if (cv) {
    const importDir = join(ctx.paths.dataDir, "import");
    mkdirSync(importDir, { recursive: true });
    cvPath = join(importDir, basename(absolute(w, unquote(cv))));
    cpSync(absolute(w, unquote(cv)), cvPath);
  }
  const prompt = [
    `Read docs/agents/profile-interview.md and follow it.`,
    `The user data directory is ${ctx.paths.dataDir}.`,
    cvPath ? `The user's CV is ${cvPath}.` : "The user has no CV file: interview them from the start.",
  ].join(" ");
  const agent = AGENTS.find((a) => a.command === choice)!;
  const args = agent.args(prompt);
  if (args === null) {
    p.note(`${agent.label} opens next. Paste this as your first message:\n\n${prompt}`, "Interview");
    await p.confirm({ message: "Ready?" });
  } else {
    p.log("info", `${agent.label} opens now. Exit it (Ctrl-D or /exit) when the interview is done to come back here.`);
  }
  const code = await ctx.system.interactive(agent.command, args ?? [], { cwd: ctx.root, env: { AUTOPILOT_DATA: ctx.paths.dataDir } });
  if (code !== 0) p.log("warn", `${agent.label} exited with ${code}. Run \`otium init cv\` to go on later.`);
  else p.log("success", "Back from the interview.");
}

function unquote(v: string): string {
  return v.trim().replace(/^['"]|['"]$/g, "").replace(/\\ /g, " ");
}

// --- 5. What you are looking for ----------------------------------------------------------

const KINDS: { key: string; label: string; dach?: boolean; per: string; amount: string }[] = [
  { key: "full_time", label: "Full-time", per: "a year", amount: "60000" },
  { key: "internship", label: "Internship", per: "a month", amount: "1800" },
  { key: "werkstudent", label: "Working student (Werkstudent)", dach: true, per: "an hour", amount: "18" },
];

async function stepSearch(w: Wizard): Promise<void> {
  const { ctx, p } = w;
  const current = absolute(w, ctx.env["AUTOPILOT_SEARCH"] ?? join(ctx.root, "search.yml"));
  const search = new YamlFile(current);
  const titles = (lang: string) => ((search.doc.getIn(["titles", lang]) as { toJSON(): unknown } | undefined)?.toJSON() as string[] | undefined) ?? [];
  const profile = existsSync(ctx.paths.profilePath) ? new YamlFile(ctx.paths.profilePath) : null;
  const r = region(profile?.str(["application_details", "address", "country"]) ?? "");
  const salary = (key: string) => profile?.str(["application_details", "salary_expectation", key]) ?? "";
  const target = join(ctx.paths.dataDir, "search.yml");
  const ownSearch = current === target;
  if (ownSearch) {
    const en = titles("en");
    const set = KINDS.filter((k) => salary(k.key)).map((k) => `${k.label.toLowerCase()} ${salary(k.key)}`);
    const keep = await p.select({
      message: `You look for ${en.slice(0, 6).join(", ")}${en.length > 6 ? ", ..." : ""}${set.length ? `; salary: ${set.join(", ")}` : ""}.`,
      options: [
        { value: "keep", label: "Keep it" },
        { value: "change", label: "Change it" },
      ],
    });
    if (keep === "keep") return;
  }

  const kinds = KINDS.filter((k) => !k.dach || r.dach || salary(k.key));
  const chosen = await p.multiselect({
    message: "Which kinds of jobs?",
    options: kinds.map((k) => ({ value: k.key, label: k.label })),
    initial: kinds.filter((k) => salary(k.key)).map((k) => k.key),
    required: true,
  });
  const list = (v: string) => v.split(",").map((s) => s.trim()).filter(Boolean);
  const en = list(await p.text({
    message: "Job titles or topics, comma-separated",
    initial: ownSearch ? titles("en").join(", ") : undefined,
    placeholder: "Data Engineer, Backend, Python, Platform",
  }));
  const de = r.dach || (ownSearch && titles("de").length)
    ? list(await p.text({ message: "The same in German, for German postings (optional)", initial: ownSearch ? titles("de").join(", ") || undefined : undefined, optional: true, placeholder: "Dateningenieur, Softwareentwicklung" }))
    : [];

  if (profile) {
    p.section("Salary");
    p.log("info", "Forms often ask for it. Leave one empty and the agent leaves that field for you.");
    for (const k of KINDS) {
      const value = chosen.includes(k.key)
        ? await p.text({ message: `${k.label}, ${k.per}`, initial: salary(k.key) || undefined, placeholder: money(r, k.amount), optional: true })
        : "";
      profile.set(["application_details", "salary_expectation", k.key], value);
    }
    profile.save();
  }

  if (!ownSearch) cpSync(current, target);
  const out = new YamlFile(target);
  out.set(["titles", "en"], en);
  out.set(["titles", "de"], de);
  out.save();
  saveEnv(w, { AUTOPILOT_SEARCH: homePath(target, ctx.system.home) });
  p.log("success", `Saved to ${shown(w, target)}. Places, exclusions and scoring are in the same file.`);
}

// --- 6. Mailbox --------------------------------------------------------------------------

interface ImapKind {
  label: string;
  host: string;
  plus: boolean;
  password: string;
}

const IMAP_KINDS: Record<string, ImapKind> = {
  gmail: {
    label: "Gmail",
    host: "imap.gmail.com",
    plus: true,
    password: "Gmail needs an app password: turn on 2-Step Verification, then create one at\nhttps://myaccount.google.com/apppasswords (name it otium).",
  },
  icloud: { label: "iCloud Mail", host: "imap.mail.me.com", plus: true, password: "iCloud needs an app-specific password: create one at https://account.apple.com\n(Sign-In and Security, App-Specific Passwords)." },
  fastmail: { label: "Fastmail", host: "imap.fastmail.com", plus: true, password: "Create an app password in Fastmail: Settings, Privacy & Security, App passwords\n(access: IMAP only)." },
  outlook: {
    label: "Outlook / Hotmail",
    host: "outlook.office365.com",
    plus: true,
    password: "Microsoft may refuse password sign-in for Outlook.com accounts (it wants OAuth).\nTry an app password from https://account.microsoft.com/security; if it is refused, use another mailbox.",
  },
  gmx: { label: "GMX", host: "imap.gmx.net", plus: false, password: "Turn on IMAP in GMX (Settings, POP3 & IMAP), then use your account password." },
  other: { label: "Another IMAP server", host: "", plus: false, password: "Use an app password if your provider offers one, else the account password." },
};

async function stepMail(w: Wizard): Promise<void> {
  const { p } = w;
  p.note(
    [
      "The agent makes accounts on company portals (Workday, SuccessFactors and similar)",
      "with an address of its own, and reads their verification codes from your mailbox.",
      "It only reads, and only mail sent to that address; it never sends, moves or deletes mail.",
    ].join("\n"),
    "Mailbox",
  );
  const current = mailProvider(w.ctx.env);
  for (;;) {
    const provider = await p.select<MailProviderName>({
      message: "Which mailbox?",
      initial: current,
      options: [
        { value: "imap", label: "My own mailbox over IMAP", hint: "Gmail, iCloud, Fastmail, Outlook, GMX, any IMAP" },
        { value: "mailflare", label: "Mailflare", hint: "a domain routed to Mailflare" },
        { value: "none", label: "None", hint: "no portal accounts; those jobs are left for you" },
      ],
    });
    const done = provider === "imap" ? await mailImap(w) : provider === "mailflare" ? await mailMailflare(w) : await mailNone(w);
    if (done) return;
  }
}

async function accountAddress(w: Wizard, suggestion: string): Promise<string> {
  const pipeline = new YamlFile(w.ctx.paths.pipelinePath);
  const now = pipeline.str(["accounts", "address"]);
  const address = await w.p.text({
    message: "Address the agent signs up with",
    initial: now && now !== EXAMPLE_ACCOUNT ? now : suggestion,
    validate: email,
  });
  pipeline.set(["accounts", "address"], address);
  pipeline.save();
  return address;
}

async function localKey(w: Wizard): Promise<string> {
  await w.ctx.system.keychain.set(SERVICES.model, "otium model API key (local server, no real key)", "local");
  w.p.log("info", "A local server needs no key: stored the placeholder \"local\" in the Keychain.");
  return "local";
}

async function storedSecret(w: Wizard, service: string, what: string, note?: string, fresh = false): Promise<string> {
  const { ctx, p } = w;
  const stored = fresh ? null : await ctx.system.keychain.get(service);
  if (stored && (await p.confirm({ message: `Keep the ${what} stored in the Keychain?` }))) return stored;
  if (note) p.note(note, what[0]!.toUpperCase() + what.slice(1));
  const value = await p.secret({ message: `Paste the ${what} (hidden)` });
  await ctx.system.keychain.set(service, `otium ${what}`, value);
  p.log("success", `Stored in the Keychain as ${service}.`);
  return value;
}

/** Returns false to choose the mailbox again. */
async function mailImap(w: Wizard): Promise<boolean> {
  const { ctx, p } = w;
  const hostNow = ctx.env["AUTOPILOT_IMAP_HOST"];
  const kindNow = Object.entries(IMAP_KINDS).find(([, k]) => k.host && k.host === hostNow)?.[0] ?? (hostNow ? "other" : "gmail");
  const kindId = await p.select({
    message: "Which provider?",
    initial: kindNow,
    options: Object.entries(IMAP_KINDS).map(([value, k]) => ({ value, label: k.label })),
  });
  const kind = IMAP_KINDS[kindId]!;
  let host = kind.host;
  let port = "993";
  if (kindId === "other") {
    host = await p.text({ message: "IMAP server", initial: hostNow, placeholder: "imap.example.com" });
    port = await p.text({ message: "Port (993 is IMAP over TLS)", initial: ctx.env["AUTOPILOT_IMAP_PORT"] ?? "993", validate: (v) => (/^\d+$/.test(v) ? undefined : "A number.") });
  }
  let own = "";
  try {
    own = new YamlFile(ctx.paths.profilePath).str(["personal", "email"]);
  } catch {
    own = "";
  }
  const user = await p.text({ message: `Your ${kind.label} address (the login)`, initial: ctx.env["AUTOPILOT_IMAP_USER"] ?? (own.endsWith(`@${kind.host.replace(/^imap\./, "")}`) ? own : undefined), validate: email });
  const [local, domain] = user.split("@") as [string, string];
  if (kind.plus) p.log("info", `A plus address such as ${local}+jobs@${domain} arrives in your inbox, and portals see an address of its own.`);
  const address = await accountAddress(w, kind.plus ? `${local}+jobs@${domain}` : user);
  for (let fresh = false; ; fresh = true) {
    const password = await storedSecret(w, SERVICES.imap, "IMAP password", kind.password, fresh);
    const source = ctx.system.mailSource({ AUTOPILOT_MAIL: "imap", AUTOPILOT_IMAP_HOST: host, AUTOPILOT_IMAP_PORT: port, AUTOPILOT_IMAP_USER: user, AUTOPILOT_IMAP_PASSWORD: password });
    const r = await p.spin(`Signing in to ${host}`, () => mailboxSignIn(source!, address), (r) => (r.ok ? `Signed in to ${host}; no mail was opened.` : "Sign-in failed."));
    if (r.ok) break;
    p.log("error", r.error);
    const next = await p.select({
      message: "What now?",
      options: [
        { value: "again", label: "Enter the password again" },
        { value: "keep", label: "Save the settings anyway", hint: "doctor checks again later" },
        { value: "back", label: "Choose another mailbox" },
      ],
    });
    if (next === "back") return false;
    if (next === "keep") break;
  }
  saveEnv(w, { AUTOPILOT_MAIL: "imap", AUTOPILOT_IMAP_HOST: host, AUTOPILOT_IMAP_USER: user, AUTOPILOT_IMAP_PORT: port === "993" ? null : port });
  p.log("success", `Mail to ${address} is read from ${user}.`);
  return true;
}

async function mailMailflare(w: Wizard): Promise<boolean> {
  const { ctx, p } = w;
  p.note("Create a mailbox and a read-only MCP key first: docs/setup/prerequisites.md, steps 2 and 3.", "Mailflare");
  const url = await p.text({
    message: "Mailflare MCP URL",
    initial: ctx.env["MAILFLARE_MCP_URL"],
    placeholder: "https://mailflare.example.workers.dev/mcp",
    validate: (v) => (/^https:\/\//.test(v) ? undefined : "An https:// URL."),
  });
  const address = await accountAddress(w, "");
  const key = await storedSecret(w, SERVICES.mailflare, "Mailflare MCP key");
  let own = "";
  try {
    own = new YamlFile(ctx.paths.profilePath).str(["personal", "email"]);
  } catch {
    own = "";
  }
  const findings = await p.spin("Checking the key", () => mailflareKey(ctx.system.fetch, url, key, address, own), (f) => (f.every((x) => x.ok) ? "The key works and can only read." : "The key has problems."));
  for (const f of findings) p.log(f.ok ? "success" : "error", f.message);
  if (!findings.every((f) => f.ok) && !(await p.confirm({ message: "Save these settings anyway?", initial: false }))) return false;
  saveEnv(w, { AUTOPILOT_MAIL: "mailflare", MAILFLARE_MCP_URL: url });
  return true;
}

async function mailNone(w: Wizard): Promise<boolean> {
  const { p } = w;
  const sure = await p.confirm({
    message: "Without a mailbox, a job that needs a portal account is left for you, and confirmation mails are not read. Go on?",
    initial: true,
  });
  if (!sure) return false;
  const pipeline = new YamlFile(w.ctx.paths.pipelinePath);
  pipeline.set(["accounts", "address"], "");
  pipeline.save();
  saveEnv(w, { AUTOPILOT_MAIL: "none" });
  return true;
}

// --- 7. Model ----------------------------------------------------------------------------

async function stepModel(w: Wizard): Promise<void> {
  const { ctx, p } = w;
  const agent = ctx.env["AUTOPILOT_AGENT"];
  if (agent && agent !== "hermes") {
    p.log("info", `Not needed: ${agent === "claude" ? "Claude Code" : agent === "codex" ? "Codex" : agent} uses the model of your own account. Run \`otium init model\` if you also use Hermes.`);
    return;
  }
  p.note(
    [
      "The agent's model calls go to an OpenAI-compatible endpoint: your own server, OpenRouter,",
      "a provider's API or a local one (LM Studio, Ollama, vLLM). Its key stays in the Keychain;",
      "the agent never sees it.",
    ].join("\n"),
    "Model",
  );
  for (;;) {
    const api = (await p.text({
      message: "Endpoint base URL (the part before /chat/completions)",
      initial: modelEnv(ctx.env, "API"),
      placeholder: "https://openrouter.ai/api/v1, or a local one: http://localhost:11434/v1 (Ollama), http://localhost:8080/v1 (llama.cpp)",
      validate: (v) => (/^https?:\/\//.test(v) ? undefined : "An http:// or https:// URL."),
    })).replace(/\/+$/, "");
    // A server on this machine needs no real key; a placeholder keeps the proxy's header filled.
    const local = isLocalEndpoint(api);
    const key = local ? (await ctx.system.keychain.get(SERVICES.model)) ?? (await localKey(w)) : await storedSecret(w, SERVICES.model, "model API key");
    const listed = await p.spin("Asking the endpoint for its models", () => listModels(ctx.system.fetch, api, key), (r) => (r.ok ? `${r.models.length} models listed.` : "No model list."));
    let models: string[];
    let vision: string[];
    const nowText = modelNames(ctx.env, "MODELS");
    const nowVision = modelNames(ctx.env, "VISION_MODELS");
    if (listed.ok && listed.models.length) {
      const opts: Choice<string>[] = listed.models.map((m) => ({ value: m, label: m }));
      const main = await p.select({ message: "Main model (reads pages and fills forms)", options: opts, initial: listed.models.includes(nowText[0] ?? "") ? nowText[0] : undefined });
      const fallbacks = await p.multiselect({
        message: "Fallbacks, used when the main model fails (optional)",
        options: opts.filter((o) => o.value !== main),
        initial: nowText.slice(1).filter((m) => listed.models.includes(m)),
      });
      models = [main, ...fallbacks];
      const v = await p.select({
        message: "Model for screenshots (must accept images)",
        options: [...opts, { value: "", label: "None", hint: "screenshots are not read" }],
        initial: listed.models.includes(nowVision[0] ?? "") ? nowVision[0] : "",
      });
      vision = v ? [v] : [];
    } else {
      if (!listed.ok) p.log("warn", `${listed.error}. Type the model names instead.`);
      const list = (v: string) => v.split(",").map((s) => s.trim()).filter(Boolean);
      models = list(await p.text({ message: "Model names, best first, comma-separated", initial: nowText.join(",") || undefined }));
      vision = list(await p.text({ message: "Model for screenshots (accepts images)", optional: true, initial: nowVision.join(",") || undefined }));
    }
    if (local) {
      const context = await localContext(ctx.system.fetch, api, models[0]!);
      const warning = contextWarning(context, models[0]!);
      if (warning) p.log("warn", warning);
      else if (context.tokens !== null) p.log("success", `${models[0]} runs with a context of ${context.tokens} tokens.`);
    }
    const ping = await p.spin(`Calling ${models[0]}`, () => pingModel(ctx.system.fetch, api, key, models[0]!), (r) => (r.ok ? `${models[0]} answered in ${(r.ms / 1000).toFixed(1)} s.` : `${models[0]} did not answer.`));
    if (!ping.ok) {
      p.log("error", ping.error);
      const next = await p.select({
        message: "What now?",
        options: [
          { value: "again", label: "Change the settings" },
          { value: "keep", label: "Save them anyway", hint: "doctor checks again later" },
        ],
      });
      if (next === "again") continue;
    }
    saveEnv(w, {
      AUTOPILOT_MODEL_API: api,
      AUTOPILOT_MODEL_MODELS: models.join(","),
      AUTOPILOT_MODEL_VISION_MODELS: vision.length ? vision.join(",") : null,
      // The settings' older names, so the new ones are the only ones left in autopilot.env.
      AUTOPILOT_LISA_API: null,
      AUTOPILOT_LISA_MODELS: null,
      AUTOPILOT_LISA_VISION_MODELS: null,
    });
    return;
  }
}

// --- 8. Portal passwords -------------------------------------------------------------------

async function stepPasswords(w: Wizard): Promise<void> {
  const { ctx, p } = w;
  if (!(await ctx.system.keychain.has(SERVICES.vault))) {
    if (!ctx.system.which("age-keygen")) {
      p.log("error", "age is not installed (brew install age): run `otium init passwords` after installing it.");
      return;
    }
    p.log("info", "Making the vault key: portal passwords are kept encrypted with it in runs/vault.age.");
    const code = await ctx.system.interactive("bash", ["scripts/keychain-setup.sh", "vault"], { cwd: ctx.root });
    if (code !== 0) {
      p.log("error", "The vault key was not made.");
      return;
    }
  } else p.log("success", "The vault key is in the Keychain.");
  if (mailProvider(ctx.env) === "none") return;
  const address = new YamlFile(ctx.paths.pipelinePath).str(["accounts", "address"]);
  const vaultExists = existsSync(join(ctx.root, "runs", "vault.age"));
  p.note(
    [
      `The agent signs up on company portals as ${address} with one password of yours.`,
      "Pick one you use nowhere else. It is stored encrypted and typed into the portal for you;",
      "the agent never sees it. `scripts/otium.sh vault` shows the accounts made.",
    ].join("\n"),
    "Portal password",
  );
  if (!(await p.confirm({ message: vaultExists ? "Set a new portal password (replaces the current one)?" : "Set the portal password now?", initial: !vaultExists }))) return;
  const code = await ctx.system.interactive("bash", ["scripts/otium.sh", "vault", "set-default", "--email", address], { cwd: ctx.root });
  if (code === 0) p.log("success", "Portal password saved in the vault.");
  else p.log("error", "The portal password was not saved; run `otium init passwords` to try again.");
}

// --- 9. Finish ---------------------------------------------------------------------------

// --- Notifications and nightly runs ---------------------------------------------------------

const DASHBOARD = "http://127.0.0.1:6090/";

async function stepNights(w: Wizard): Promise<void> {
  const { ctx, p } = w;
  p.section("Notifications");
  if (ctx.system.which("terminal-notifier")) {
    if (await p.confirm({ message: "Send a test notification? A job that needs you is announced this way.", initial: true })) {
      const out = await ctx.system.run("terminal-notifier", [
        "-title", "Otium", "-message", "Notifications work. A click opens the dashboard.", "-open", DASHBOARD, "-group", "otium-test",
      ]);
      if (out.code === 0) {
        p.note(
          [
            "The first time, macOS asks whether terminal-notifier may show notifications: choose Allow.",
            "Nothing appeared? System Settings > Notifications > terminal-notifier: turn on Allow notifications,",
            "and pick Alerts so a job that needs you stays on screen until you look.",
          ].join("\n"),
          "Check your screen",
        );
      } else {
        p.log("warn", "terminal-notifier did not run; notifications fall back to a plain macOS one that opens nothing.");
      }
    }
  } else {
    p.log("warn", "terminal-notifier is not installed: notifications still appear, but a click does not open the job. Install it with `brew install terminal-notifier`.");
  }

  p.section("Nightly runs");
  const agents = join(ctx.system.home, "Library", "LaunchAgents");
  const current = readSchedule(agents);
  if (current) {
    const keep = await p.select({
      message: `A ${current.mode} run starts every day at ${current.time}.`,
      options: [
        { value: "keep", label: "Keep it" },
        { value: "change", label: "Change the time or mode" },
        { value: "off", label: "Turn it off", hint: "you start each night yourself" },
      ],
    });
    if (keep === "keep") return;
    if (keep === "off") {
      await install(w, "bash", ["scripts/otium.sh", "schedule", "off"]);
      return;
    }
  } else {
    const want = await p.select({
      message: "Start a night by itself every day?",
      options: [
        { value: "no", label: "No, I start each night myself", hint: "otium run, or Start on the dashboard" },
        { value: "yes", label: "Yes, at a time I choose" },
      ],
    });
    if (want === "no") return;
  }
  const time = await p.text({
    message: "Start time (HH:MM, this Mac's time)",
    initial: current?.time ?? "22:30",
    validate: (v) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(v.trim()) ? undefined : "Use HH:MM, for example 22:30."),
  });
  const mode = await p.select<"dry" | "live">({
    message: "Which kind of run?",
    options: [
      { value: "dry", label: "Dry", hint: "stops before every Submit; start here" },
      { value: "live", label: "Live", hint: "submits applications" },
    ],
    initial: current?.mode ?? "dry",
  });
  await install(w, "bash", ["scripts/otium.sh", "schedule", time.trim(), mode]);
  p.log("info", "Your Mac must be awake then (plugged in, with sleep off at night); a run missed while it slept starts when it wakes.");
}

async function stepFinish(w: Wizard): Promise<void> {
  const { ctx, p } = w;
  if (!ctx.system.which("otium") && (await p.confirm({ message: "Add the otium command to your PATH (npm link)?" }))) {
    await install(w, "npm", ["link"]);
  }
  const report = await p.spin("Checking everything", () => runChecks(ctx, { online: true }), (c) => {
    const fails = c.filter((x) => x.status === "fail").length;
    return fails ? `${fails} still to fix.` : "Everything is ready.";
  });
  p.note(formatChecks(report, false), "otium doctor");
  const ready = !report.some((c) => c.status === "fail");
  if (ready && (await p.confirm({ message: "Start the services automatically when you open Hermes or the dashboard (launchd)?", initial: false }))) {
    await install(w, "bash", ["scripts/otium.sh", "on-demand", "install"]);
  }
  const cmd = ctx.system.which("otium") ? "otium" : "./otium";
  p.note(
    [
      `${cmd} login       sign in to LinkedIn and the job boards once (services stopped)`,
      `${cmd} start       start the services`,
      `${cmd} run dry     a whole night that stops before every Submit`,
      `${cmd} open        the dashboard: what needs you, drafts, results`,
      `${cmd} run live    when the dry run looks right`,
      `${cmd} doctor      check the setup again`,
    ].join("\n"),
    "Next",
  );
  p.outro(ready ? "Setup done." : `Setup saved. Fix what doctor lists, then run \`${cmd} doctor\`.`);
}

export function stepId(value: string | undefined): StepId | typeof CV_TOOLS | undefined {
  if (!value) return undefined;
  if (value === CV_TOOLS) return CV_TOOLS;
  if ((STEPS as readonly string[]).includes(value)) return value as StepId;
  throw new Error(`No setup step "${value}". Steps: ${STEPS.join(", ")}, or ${CV_TOOLS}.`);
}

