// Runs the CV commands as a black box (spec, "Seam 2"; ADR 0001): `node src/cv/main.ts
// {command} applications/{app}` in the user data directory, and reports the exit code,
// what the command printed and the files in the application folder it wrote. A
// subprocess, so a build that hangs (it starts Chromium) can be killed on its timeout.

import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const CV_COMMANDS = ["fit", "select", "check-truth", "build", "ats-check"] as const;
export type CvCommand = (typeof CV_COMMANDS)[number];

/** Output past this many characters is cut, so a noisy script cannot flood the agent. */
const MAX_OUTPUT = 20_000;

export interface CvFile {
  /** Relative to the data directory, for example applications/Acme_AIIntern/cv.pdf. */
  path: string;
  bytes: number;
  /** Whether this run created or rewrote the file. */
  written: boolean;
}

export interface CvResult {
  command: CvCommand;
  exitCode: number;
  ok: boolean;
  stdout: string;
  stderr: string;
  /** Every file in the application folder after the run. */
  files: CvFile[];
  /** check-truth only: its --json report ({ ok, errors, notes, provisional: [{ id, critical }] }). */
  truth: { ok: boolean; errors: string[]; notes: string[]; provisional: { id: string; critical: boolean }[] } | null;
}

export interface CvRunner {
  /** The user data directory. */
  resumesDir: string;
  /** The Node binary that runs the commands. */
  node: string;
  /** The CV program (default src/cv/main.ts; tests use a fake with its command line). */
  cvScript: string;
  timeoutMs: number;
}

/** The repository's own CV program. */
export const CV_SCRIPT = fileURLToPath(new URL("../cv/main.ts", import.meta.url));

export async function runCv(runner: CvRunner, command: CvCommand, app: string): Promise<CvResult> {
  const rel = join("applications", app);
  const appDir = join(runner.resumesDir, rel);
  const before = snapshot(appDir);
  const args = [runner.cvScript, command, rel, ...(command === "check-truth" ? ["--json"] : [])];
  const { exitCode, stdout, stderr } = await exec(runner, args);
  const files = [...snapshot(appDir)].map(([name, now]) => {
    const was = before.get(name);
    return { path: join(rel, name), bytes: now.size, written: !was || was.mtimeMs !== now.mtimeMs || was.size !== now.size };
  });
  return {
    command,
    exitCode,
    ok: exitCode === 0,
    stdout: cut(stdout),
    stderr: cut(stderr),
    files,
    truth: command === "check-truth" ? truthReport(stdout) : null,
  };
}

function exec(runner: CvRunner, args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const env = { ...process.env, AUTOPILOT_DATA: runner.resumesDir, AUTOPILOT_RESUMES: runner.resumesDir };
    const child = spawn(runner.node, args, { cwd: runner.resumesDir, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      stderr += `\n(stopped after ${runner.timeoutMs} ms)`;
      child.kill("SIGKILL");
    }, runner.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ exitCode: 127, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? (signal ? 128 : 1), stdout, stderr });
    });
  });
}

function snapshot(dir: string): Map<string, { size: number; mtimeMs: number }> {
  const files = new Map<string, { size: number; mtimeMs: number }>();
  if (!existsSync(dir)) return files;
  for (const name of readdirSync(dir).sort()) {
    const s = statSync(join(dir, name));
    if (s.isFile()) files.set(name, { size: s.size, mtimeMs: s.mtimeMs });
  }
  return files;
}

function truthReport(stdout: string): CvResult["truth"] {
  try {
    const r = JSON.parse(stdout) as Record<string, unknown>;
    const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
    const provisional = Array.isArray(r["provisional"])
      ? (r["provisional"] as Record<string, unknown>[]).map((p) => ({ id: String(p["id"]), critical: p["critical"] === true }))
      : [];
    return { ok: r["ok"] === true, errors: list(r["errors"]), notes: list(r["notes"]), provisional };
  } catch {
    // The script failed before it could print its report (for example a missing file).
    return null;
  }
}

function cut(text: string): string {
  return text.length <= MAX_OUTPUT ? text : `${text.slice(0, MAX_OUTPUT)}\n… (${text.length - MAX_OUTPUT} more characters)`;
}
