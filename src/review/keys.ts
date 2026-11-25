// API keys for the dashboard chat's model providers (Anthropic, OpenAI, Google), kept in the
// login Keychain as job-autopilot.<provider>, like every other secret of the autopilot. The
// dashboard can set or remove a key and see whether one is set; it never reads one back.
// A key reaches the Keychain on `security -i`'s stdin, never in argv where `ps` would show it.
//
// AUTOPILOT_KEYS_DIR replaces the Keychain with a folder of 0600 files: the seam tests use.

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const KEY_PROVIDERS = ["anthropic", "openai", "google"] as const;
export type KeyProvider = (typeof KEY_PROVIDERS)[number];

export function isKeyProvider(v: unknown): v is KeyProvider {
  return typeof v === "string" && (KEY_PROVIDERS as readonly string[]).includes(v);
}

export interface KeyStore {
  get(provider: KeyProvider): string | null;
  set(provider: KeyProvider, key: string): void;
  remove(provider: KeyProvider): void;
}

const service = (p: KeyProvider) => `job-autopilot.${p}`;

/** The macOS login Keychain. */
export class KeychainKeys implements KeyStore {
  readonly #account = process.env["USER"] ?? "";

  get(provider: KeyProvider): string | null {
    try {
      const key = execFileSync("security", ["find-generic-password", "-a", this.#account, "-s", service(provider), "-w"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 10_000,
      }).trim();
      return key || null;
    } catch {
      return null;
    }
  }

  set(provider: KeyProvider, key: string): void {
    checkKey(key);
    // `security -i` reads its command from stdin; the key is quoted for its parser.
    const quoted = `"${key.replace(/(["\\])/g, "\\$1")}"`;
    const out = spawnSync("security", ["-i"], {
      input: `add-generic-password -U -a "${this.#account}" -s "${service(provider)}" -w ${quoted}\n`,
      encoding: "utf8",
      timeout: 10_000,
    });
    if (out.status !== 0 || /error/i.test(out.stderr ?? "")) throw new KeyError(`The Keychain did not take the ${provider} key.`);
  }

  remove(provider: KeyProvider): void {
    spawnSync("security", ["delete-generic-password", "-a", this.#account, "-s", service(provider)], { stdio: "ignore", timeout: 10_000 });
  }
}

/** A folder of 0600 files, one per provider (tests). */
export class FolderKeys implements KeyStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  get(provider: KeyProvider): string | null {
    const file = join(this.dir, provider);
    return existsSync(file) ? readFileSync(file, "utf8").trim() || null : null;
  }

  set(provider: KeyProvider, key: string): void {
    checkKey(key);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = join(this.dir, provider);
    writeFileSync(file, key, { mode: 0o600 });
    chmodSync(file, 0o600);
  }

  remove(provider: KeyProvider): void {
    rmSync(join(this.dir, provider), { force: true });
  }
}

export function keyStoreFromEnv(env: Record<string, string | undefined>): KeyStore {
  return env["AUTOPILOT_KEYS_DIR"] ? new FolderKeys(env["AUTOPILOT_KEYS_DIR"]) : new KeychainKeys();
}

function checkKey(key: string): void {
  if (!/^[\x21-\x7e]{8,400}$/.test(key)) throw new KeyError("An API key is 8 to 400 visible characters, without spaces.");
}

export class KeyError extends Error {
  override name = "KeyError";
}
