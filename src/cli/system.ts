// What the CLI needs from the Mac: finding programs, running them, the login Keychain and
// the network. The seam the tests fake; the real adapter is macSystem().
//
// Secrets go to the Keychain on stdin (`security -i`), never in argv, so they never show in
// `ps` or shell history, and they are never written to a file or printed.

import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

import { mailSourceFromEnv, type MailSource } from "../accounts/mail.ts";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface System {
  /** The program's path on PATH, or null. */
  which(command: string): string | null;
  /** Runs a program and captures its output. */
  run(command: string, args: string[], options?: { cwd?: string; env?: Record<string, string> }): Promise<RunResult>;
  /** Runs a program on this terminal (its prompts and output go to the user); returns the exit code. */
  interactive(command: string, args: string[], options?: { cwd?: string; env?: Record<string, string> }): Promise<number>;
  /** Whether a file or folder exists. */
  exists(path: string): boolean;
  keychain: {
    has(service: string): Promise<boolean>;
    /** The stored value, for the checks that sign in with it; never print it. */
    get(service: string): Promise<string | null>;
    set(service: string, label: string, value: string): Promise<void>;
    /** Forgets a stored secret (and its older name); does nothing when none is stored. */
    remove(service: string): Promise<void>;
  };
  fetch: typeof fetch;
  /** The mailbox the settings name (with its secret), for the sign-in check. */
  mailSource(env: Record<string, string | undefined>): MailSource | null;
  home: string;
  user: string;
}

/** Keychain service names; scripts/otium.sh reads the same ones. */
export const SERVICES = {
  model: "otium.model",
  imap: "otium.imap",
  mailflare: "otium.mailflare",
  vault: "otium.vault",
  pipelineToken: "otium.pipeline-token",
} as const;

/** The model key's service name before it was renamed; still read when the new one is not stored. */
const LEGACY_SERVICES: Readonly<Record<string, string>> = { [SERVICES.model]: "otium.lisa" };

function quote(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** The real System: programs on PATH, the login Keychain through `security`, and the network. */
export function macSystem(): System {
  const user = process.env["USER"] ?? "";
  const run: System["run"] = (command, args, options = {}) =>
    new Promise((resolve) => {
      const child = spawn(command, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", (e) => resolve({ code: 127, stdout, stderr: stderr + e.message }));
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });
  return {
    which(command) {
      for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
        const p = join(dir, command);
        if (dir && existsSync(p)) return p;
      }
      return null;
    },
    run,
    interactive: (command, args, options = {}) =>
      new Promise((resolve) => {
        const child = spawn(command, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, stdio: "inherit" });
        child.on("error", () => resolve(127));
        child.on("close", (code) => resolve(code ?? 1));
      }),
    exists: (path) => existsSync(path),
    keychain: {
      async has(service) {
        const found = async (s: string) => (await run("security", ["find-generic-password", "-a", user, "-s", s])).code === 0;
        const older = LEGACY_SERVICES[service];
        return (await found(service)) || (older !== undefined && (await found(older)));
      },
      async get(service) {
        for (const s of [service, LEGACY_SERVICES[service]]) {
          if (s === undefined) continue;
          const r = await run("security", ["find-generic-password", "-a", user, "-s", s, "-w"]);
          if (r.code === 0) return r.stdout.replace(/\n$/, "");
        }
        return null;
      },
      async set(service, label, value) {
        const r = spawnSync("security", ["-i"], {
          input: `add-generic-password -U -a ${quote(user)} -s ${quote(service)} -l ${quote(label)} -w ${quote(value)}\n`,
          encoding: "utf8",
        });
        if (r.status !== 0 || !(await this.has(service))) throw new Error(`could not store ${service} in the Keychain`);
      },
      async remove(service) {
        for (const s of [service, LEGACY_SERVICES[service]]) {
          if (s !== undefined) await run("security", ["delete-generic-password", "-a", user, "-s", s]);
        }
      },
    },
    fetch: globalThis.fetch,
    mailSource: (env) => mailSourceFromEnv({ ...env }).source,
    home: homedir(),
    user,
  };
}
