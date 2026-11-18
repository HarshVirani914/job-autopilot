// The vault (spec "Secrets and the vault"): an age-encrypted YAML file in a Docker volume
// with one entry per site, the login email, a generated 24-character password and the
// date it was created. It is encrypted to the recipient of the age identity in
// AUTOPILOT_VAULT_KEY, so Harsh can open it with `age -d -i <key> vault.age`.
//
// Nothing here returns or logs a password: the only ways out are `secrets()`, which the
// browser proxy uses to remove passwords from what the agent reads, and `password()`,
// which fill_password hands straight to the browser's key presses. Errors name the file,
// never its contents.

import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { Decrypter, Encrypter, identityToRecipient } from "age-encryption";
import { parse, stringify } from "yaml";

/** A request the account tools refuse; reported to the agent as a tool error. */
export class AccountsError extends Error {}

export interface VaultEntry {
  /** The login email the account was created with. */
  email: string;
  /** ISO timestamp. */
  created: string;
}

interface StoredEntry extends VaultEntry {
  password: string;
}

export const PASSWORD_LENGTH = 24;

// No look-alikes (I, l, O, 0, 1), and only symbols that Playwright's keyboard.press
// types as one character on any layout and that need no escaping in JSON or HTML:
// no quotes, backslash, angle brackets, ampersand or "+" (press() reads it as a chord).
const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const LOWER = "abcdefghijkmnopqrstuvwxyz";
const DIGITS = "23456789";
const SYMBOLS = "!#$%*-_.?@";
const ALL = UPPER + LOWER + DIGITS + SYMBOLS;

/** A random 24-character password with at least one upper, lower, digit and symbol, as most portals require. */
export function generatePassword(): string {
  const pick = (set: string): string => set[randomInt(set.length)] as string;
  const chars = [pick(UPPER), pick(LOWER), pick(DIGITS), pick(SYMBOLS)];
  while (chars.length < PASSWORD_LENGTH) chars.push(pick(ALL));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j] as string, chars[i] as string];
  }
  return chars.join("");
}

export class Vault {
  readonly #path: string;
  readonly #identity: string | null;
  readonly #now: () => Date;

  /** `identity` is the age secret key (AGE-SECRET-KEY-1…); null refuses every use. */
  constructor(path: string, identity: string | null, now: () => Date) {
    this.#path = path;
    this.#identity = identity;
    this.#now = now;
  }

  /** The site's entry without its password, or undefined. */
  async entry(site: string): Promise<VaultEntry | undefined> {
    const stored = (await this.#read())[site];
    return stored ? { email: stored.email, created: stored.created } : undefined;
  }

  /**
   * The site's entry, created with `email` and a new unique password when there is none.
   * `replace` makes a new one even when there is (a site that blocked the first address).
   */
  async ensure(site: string, email: string, replace = false): Promise<{ entry: VaultEntry; created: boolean }> {
    const entries = await this.#read();
    const existing = entries[site];
    if (existing && !replace) return { entry: { email: existing.email, created: existing.created }, created: false };
    const taken = new Set(Object.values(entries).map((e) => e.password));
    let password = generatePassword();
    while (taken.has(password)) password = generatePassword();
    const entry = { email, password, created: this.#now().toISOString() };
    await this.#write({ ...entries, [site]: entry });
    return { entry: { email, created: entry.created }, created: true };
  }

  /** The site's password, for typing into the browser only. */
  async password(site: string): Promise<string> {
    const stored = (await this.#read())[site];
    if (!stored) throw new AccountsError(`The vault has no entry for ${site}.`);
    return stored.password;
  }

  /** Every password in the vault, for the browser proxy to remove from responses. */
  async secrets(): Promise<string[]> {
    return Object.values(await this.#read()).map((e) => e.password);
  }

  async #read(): Promise<Record<string, StoredEntry>> {
    const identity = this.#key();
    if (!existsSync(this.#path)) return {};
    let doc: unknown;
    try {
      const decrypter = new Decrypter();
      decrypter.addIdentity(identity);
      doc = parse(await decrypter.decrypt(readFileSync(this.#path), "text"));
    } catch {
      // The error could quote the decrypted text; say only which file failed.
      throw new AccountsError(`Cannot open the vault ${this.#path} with AUTOPILOT_VAULT_KEY.`);
    }
    const sites = (doc as { sites?: unknown } | null)?.sites ?? {};
    if (typeof sites !== "object" || sites === null || Array.isArray(sites)) {
      throw new AccountsError(`The vault ${this.#path} is invalid: sites is not a mapping.`);
    }
    const entries: Record<string, StoredEntry> = {};
    for (const [site, raw] of Object.entries(sites)) {
      const e = raw as Partial<StoredEntry> | null;
      if (typeof e?.email !== "string" || typeof e.password !== "string" || typeof e.created !== "string") {
        throw new AccountsError(`The vault ${this.#path} is invalid: the entry for ${site} needs email, password and created.`);
      }
      entries[site] = { email: e.email, password: e.password, created: e.created };
    }
    return entries;
  }

  async #write(entries: Record<string, StoredEntry>): Promise<void> {
    const encrypter = new Encrypter();
    encrypter.addRecipient(await identityToRecipient(this.#key()));
    const sorted = Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)));
    const data = await encrypter.encrypt(stringify({ sites: sorted }));
    mkdirSync(dirname(this.#path), { recursive: true });
    // Write beside the vault and rename, so a crash never leaves half a file.
    const tmp = `${this.#path}.tmp`;
    writeFileSync(tmp, data, { mode: 0o600 });
    renameSync(tmp, this.#path);
  }

  #key(): string {
    if (!this.#identity) throw new AccountsError("The vault key is not set (AUTOPILOT_VAULT_KEY); accounts cannot be created or used.");
    return this.#identity;
  }
}
