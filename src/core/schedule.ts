// The core's schedule: one launchd job that starts a harness headless to work a run, on the
// days and at the time the user picked. Owns the job's files and reading them back, and the
// start's own record of how it ended; it leaves Hermes's job (dev.otium.nightly, `otium schedule`)
// alone, never chooses a model and never holds the pipeline token.

import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { Refusal } from "./refusal.ts";
import type { HeadlessHarness, Target } from "./plugins.ts";

export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Day = (typeof DAYS)[number];

const LABEL = "dev.otium.core-run";
const SKILL = "otium-run";
const SERVER = "otium";

export type Schedule = {
  harness: HeadlessHarness;
  days: Day[];
  time: string;
  dryRun: boolean;
  /** The script launchd runs; running it by hand is the same start. */
  wrapper: string;
  lastStart: { at: string; ok: boolean; exit: number; log: string } | null;
};

type Env = Record<string, string | undefined>;

function places(dataDir: string, env: Env) {
  const home = env["HOME"] || process.env["HOME"] || homedir();
  const folder = join(dataDir, ".schedule");
  return {
    folder,
    plist: join(env["AUTOPILOT_LAUNCH_AGENTS"] || join(home, "Library", "LaunchAgents"), `${LABEL}.plist`),
    launchctl: env["AUTOPILOT_LAUNCHCTL"] || "launchctl",
    wrapper: (harness: string) => join(folder, `run-${harness}.sh`),
    last: join(folder, "last-start.json"),
    log: join(folder, "run.log"),
  };
}

const quote = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/** What the harness is asked: the same words every night, naming no model. */
function prompt(dryRun: boolean): string {
  return `Use the ${SKILL} skill. Start ${dryRun ? "a dry run (start_run with dry_run true), so nothing is ever submitted" : "a run"} and work it until it is over or needs the user, then stop.`;
}

function commandLine(t: Target, dryRun: boolean): string[] {
  if (t.harness === "claude") {
    return [t.command, "-p", prompt(dryRun), "--permission-mode", "dontAsk", "--allowedTools", "mcp__plugin_otium_otium,mcp__plugin_otium_browser,Skill,Read"];
  }
  return [t.command, "exec", "--skip-git-repo-check", "--sandbox", "read-only", "-c", 'approval_policy="never"', "-c", `mcp_servers.${SERVER}.default_tools_approval_mode="approve"`, "-c", "mcp_servers.otium-browser.default_tools_approval_mode=\"approve\"", prompt(dryRun)];
}

function wrapperText(t: Target, dryRun: boolean, p: ReturnType<typeof places>): string {
  return `#!/bin/bash
# Written by Otium; launchd runs it. It records how the start ended in last-start.json.
dir=${quote(p.folder)}
echo "--- $(date '+%Y-%m-%d %H:%M:%S') start" >> "$dir/run.log"
: "\${AUTOPILOT_PIPELINE_TOKEN:=$(/usr/bin/security find-generic-password -a "$USER" -s otium.pipeline-token -w 2>/dev/null)}"
export AUTOPILOT_PIPELINE_TOKEN
${commandLine(t, dryRun).map(quote).join(" ")} >> "$dir/run.log" 2>&1
code=$?
printf '{"at":"%s","exit":%d}\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$code" > "$dir/last-start.json"
exit $code
`;
}

function plistText(t: Target, days: Day[], time: string, p: ReturnType<typeof places>): string {
  const [hour, minute] = time.split(":").map(Number) as [number, number];
  const at = `<key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>${minute}</integer>`;
  const interval = days.length === DAYS.length ? `<dict>${at}</dict>` : `<array>${days.map((d) => `<dict><key>Weekday</key><integer>${DAYS.indexOf(d) + 1}</integer>${at}</dict>`).join("")}</array>`;
  const path = [...new Set([dirname(t.command), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"])].join(":");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>${p.wrapper(t.harness)}</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${path}</string><key>HOME</key><string>${t.home}</string></dict>
  <key>WorkingDirectory</key><string>${t.dataDir}</string>
  <key>StartCalendarInterval</key>
  ${interval}
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>${p.log}</string>
  <key>StandardErrorPath</key><string>${p.log}</string>
</dict>
</plist>
`;
}

function launchctl(p: ReturnType<typeof places>, env: Env, args: string[], fine = false): Promise<void> {
  return new Promise((done, failed) => {
    execFile(p.launchctl, args, { env: env as NodeJS.ProcessEnv, timeout: 30_000 }, (error, stdout, stderr) => {
      if (!error || fine) return done();
      failed(new Refusal(`launchctl ${args[0]} failed: ${(stderr || stdout || error.message).trim().split("\n")[0]}`));
    });
  });
}

/** The tail of the start's log: what a failed start printed. */
function tail(file: string): string {
  return existsSync(file) ? readFileSync(file, "utf8").slice(-4000) : "";
}

/** The schedule as its files say it, with how the last start ended; null when there is none. */
export function readSchedule(dataDir: string, env: Env): Schedule | null {
  const p = places(dataDir, env);
  if (!existsSync(p.plist)) return null;
  const text = readFileSync(p.plist, "utf8");
  const harness = /run-(claude|codex)\.sh/.exec(text)?.[1] as HeadlessHarness | undefined;
  const hour = /<key>Hour<\/key><integer>(\d+)<\/integer>/.exec(text)?.[1];
  const minute = /<key>Minute<\/key><integer>(\d+)<\/integer>/.exec(text)?.[1];
  if (!harness || hour === undefined || minute === undefined) return null;
  const weekdays = [...text.matchAll(/<key>Weekday<\/key><integer>(\d+)<\/integer>/g)].map((m) => Number(m[1]));
  const wrapper = p.wrapper(harness);
  const dryRun = !existsSync(wrapper) || /dry run/.test(readFileSync(wrapper, "utf8"));
  let lastStart: Schedule["lastStart"] = null;
  if (existsSync(p.last)) {
    try {
      const last = JSON.parse(readFileSync(p.last, "utf8")) as { at: string; exit: number };
      lastStart = { at: last.at, exit: last.exit, ok: last.exit === 0, log: tail(p.log) };
    } catch {
      // A half-written record is read again on the next look.
    }
  }
  return { harness, days: weekdays.length === 0 ? [...DAYS] : DAYS.filter((_, i) => weekdays.includes(i + 1)), time: `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`, dryRun, wrapper, lastStart };
}

/** Writes the job and loads it into launchd, replacing an earlier one of Otium's; refused when launchd will not load it. */
export async function setSchedule(t: Target, days: Day[], time: string, dryRun: boolean): Promise<Schedule> {
  const p = places(t.dataDir, t.env);
  mkdirSync(p.folder, { recursive: true });
  mkdirSync(dirname(p.plist), { recursive: true });
  writeFileSync(p.wrapper(t.harness), wrapperText(t, dryRun, p));
  chmodSync(p.wrapper(t.harness), 0o755);
  for (const other of ["claude", "codex"]) if (other !== t.harness) rmSync(p.wrapper(other), { force: true });
  rmSync(p.last, { force: true });
  await launchctl(p, t.env, ["bootout", `gui/${process.getuid?.() ?? 501}/${LABEL}`], true);
  writeFileSync(p.plist, plistText(t, DAYS.filter((d) => days.includes(d)), time, p));
  await launchctl(p, t.env, ["bootstrap", `gui/${process.getuid?.() ?? 501}`, p.plist]);
  const set = readSchedule(t.dataDir, t.env);
  if (!set) throw new Refusal("The schedule could not be read back after it was written.");
  return set;
}

/** Unloads and deletes the job and its script; refused when there is none. */
export async function removeSchedule(dataDir: string, env: Env): Promise<Schedule> {
  const p = places(dataDir, env);
  const was = readSchedule(dataDir, env);
  if (!was) throw new Refusal("There is no schedule to remove.");
  await launchctl(p, env, ["bootout", `gui/${process.getuid?.() ?? 501}/${LABEL}`], true);
  rmSync(p.plist, { force: true });
  rmSync(p.wrapper(was.harness), { force: true });
  return was;
}
