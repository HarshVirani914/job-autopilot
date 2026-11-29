// Init step "cv": gets the user's experience and stories into the user data directory,
// by hand or by an agent interview. Does not write library sentences itself and does not
// judge the stories; the CV tools check them.

import { cpSync, existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { YamlFile } from "../yamlfile.ts";
import { type Wizard, absolute, shown } from "./shared.ts";

const AGENTS: { command: string; label: string; args: (prompt: string) => string[] | null }[] = [
  { command: "claude", label: "Claude Code", args: (prompt) => [prompt] },
  { command: "codex", label: "Codex", args: (prompt) => [prompt] },
  { command: "agy", label: "Antigravity CLI", args: (prompt) => ["-i", prompt] },
  { command: "hermes", label: "Hermes Agent", args: () => null },
  { command: "opencode", label: "OpenCode", args: () => null },
];

/** Offers the by-hand or interviewed way to replace the example person's stories; a non-zero exit of the agent is reported, not thrown. */
export async function stepCv(w: Wizard): Promise<void> {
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
