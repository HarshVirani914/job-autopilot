// Init step "tools": installs the missing programs the other steps need, through
// Homebrew, and points at the Hermes installer. Installs nothing without asking.

import { HERMES_INSTALL, TOOLS } from "../checks.ts";
import { type Wizard, install } from "./shared.ts";

/** Lists missing tools and offers to install them; `only` limits the check to those ids. */
export async function stepTools(w: Wizard, only?: string[]): Promise<void> {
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
