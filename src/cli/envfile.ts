// autopilot.env, the launcher's KEY=VALUE settings file in the repository root (git
// ignores it). Setting a key replaces its line, or uncomments a commented one, or adds it
// at the end; every other line and comment stays. Never holds a secret.

import { existsSync, readFileSync, writeFileSync } from "node:fs";

const HEADER = `# Settings for scripts/autopilot.sh, written by \`job-autopilot init\` (examples/autopilot.env
# lists them all). One KEY=VALUE per line, no quotes; a leading ~/ is your home folder.
# A variable set in the environment wins over this file. Secrets never go here: they
# live in the Keychain.
`;

export class EnvFile {
  readonly path: string;
  #lines: string[];

  constructor(path: string) {
    this.path = path;
    this.#lines = existsSync(path) ? readFileSync(path, "utf8").replace(/\n$/, "").split("\n") : HEADER.replace(/\n$/, "").split("\n");
  }

  /** The values set (commented lines are not set). */
  values(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of this.#lines) {
      const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line);
      if (m) out[m[1] as string] = m[2] as string;
    }
    return out;
  }

  get(key: string): string | undefined {
    return this.values()[key];
  }

  set(key: string, value: string): void {
    if (/[\n\r]/.test(value)) throw new Error(`${key}: a value cannot span lines`);
    const line = `${key}=${value}`;
    const at = this.#lines.findIndex((l) => l.startsWith(`${key}=`));
    if (at >= 0) {
      this.#lines[at] = line;
      return;
    }
    const commented = this.#lines.findIndex((l) => new RegExp(`^#\\s*${key}=`).test(l));
    if (commented >= 0) this.#lines[commented] = line;
    else this.#lines.push(line);
  }

  /** Comments the key out, so the file still shows it. */
  unset(key: string): void {
    this.#lines = this.#lines.map((l) => (l.startsWith(`${key}=`) ? `# ${l}` : l));
  }

  save(): void {
    writeFileSync(this.path, `${this.#lines.join("\n")}\n`);
  }
}

/** A path as autopilot.env writes it: ~/ for the home folder. */
export function homePath(path: string, home: string): string {
  return path === home ? "~" : path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;
}

/** A value from autopilot.env with its ~/ expanded. */
export function expandHome(path: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") ? `${home}/${path.slice(2)}` : path;
}
