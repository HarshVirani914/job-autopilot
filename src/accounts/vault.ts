// The vault (spec "Secrets and the vault"): an age-encrypted YAML file (runs/vault.age)
// with one entry per site, the login email, its password and the date it was created,
// and optionally the user's fixed password (`default`). A site's first sign-up takes the
// fixed password when there is one, else a generated one, and keeps it in its own entry,
// so changing the fixed password later never locks an existing account out. The user sets
// the fixed password, or one site's own, with `scripts/autopilot.sh vault set-default`
// and `vault set <site>` (src/accounts/vault-cli.ts). It is encrypted to the recipient of the age identity in
// AUTOPILOT_VAULT_KEY, so the user can open it with `age -d -i <key> vault.age`.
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
  /**
   * When the site last took the password (a sign-up it confirmed, a sign-in, or the user
   * setting it by hand), or undefined: then the account may never have been made.
   */
  confirmed?: string;
  /** When a password reset started: the new password is typed until a sign-in confirms it. */
  resetting?: string;
}

interface StoredEntry extends VaultEntry {
  password: string;
}

/** The entry without its password. */
function bare(e: StoredEntry): VaultEntry {
  return {
    email: e.email,
    created: e.created,
    ...(e.confirmed ? { confirmed: e.confirmed } : {}),
    ...(e.resetting ? { resetting: e.resetting } : {}),
  };
}

/** Generated passwords: 16 characters fit portals that cap the length (SuccessFactors allows 18). */
export const PASSWORD_LENGTH = 16;

/** The shortest password the user may set: most portals refuse fewer than 8 characters. */
export const MIN_PASSWORD_LENGTH = 8;

interface Contents {
  sites: Record<string, StoredEntry>;
  /** the user's fixed password and the email it goes with, for sites without an entry yet. */
  fixed: StoredEntry | null;
}

// No look-alikes (I, l, O, 0, 1), and only symbols that Playwright's keyboard.press
// types as one character on any layout and that need no escaping in JSON or HTML:
// no quotes, backslash, angle brackets, ampersand or "+" (press() reads it as a chord).
const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const LOWER = "abcdefghijkmnopqrstuvwxyz";
const DIGITS = "23456789";
const SYMBOLS = "!#$%*-_.?@";
const ALL = UPPER + LOWER + DIGITS + SYMBOLS;

/** A random 16-character password with at least one upper, lower, digit and symbol, as most portals require. */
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

function checkPassword(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) throw new AccountsError(`The password has ${password.length} characters; use at least ${MIN_PASSWORD_LENGTH}.`);
  if (/\s/.test(password)) throw new AccountsError("The password has a space or line break; leave those out.");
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
    const stored = (await this.#read()).sites[site];
    return stored ? bare(stored) : undefined;
  }

  /**
   * The site's entry, created with `email` and a new unique password when there is none.
   * `replace` makes a new one even when there is (a site that blocked the first address).
   */
  async ensure(site: string, email: string, replace = false): Promise<{ entry: VaultEntry; created: boolean }> {
    const contents = await this.#read();
    const existing = contents.sites[site];
    if (existing && !replace) return { entry: bare(existing), created: false };
    // The user's fixed password, with the address the account is created with; else a new
    // one, unique (a reserve move must not reuse the blocked account's).
    const password = contents.fixed && !replace ? contents.fixed.password : this.#fresh(contents);
    const entry = { email, password, created: this.#now().toISOString() };
    await this.#write({ ...contents, sites: { ...contents.sites, [site]: entry } });
    return { entry: bare(entry), created: true };
  }

  /** Marks the site's account confirmed: the site took its password. Ends a reset. */
  async confirm(site: string): Promise<VaultEntry> {
    const contents = await this.#read();
    const existing = contents.sites[site];
    if (!existing) throw new AccountsError(`The vault has no entry for ${site}.`);
    const { resetting: _, ...rest } = existing;
    const entry = { ...rest, confirmed: this.#now().toISOString() };
    await this.#write({ ...contents, sites: { ...contents.sites, [site]: entry } });
    return bare(entry);
  }

  /** Drops the site's entry: an account the site never made. */
  async forget(site: string): Promise<void> {
    const contents = await this.#read();
    const { [site]: _, ...sites } = contents.sites;
    await this.#write({ ...contents, sites });
  }

  /**
   * The password for a reset: on the first call it replaces the site's password with
   * The user's fixed one (when it is not the one that failed) or a new one, and marks the
   * reset; later calls in the same reset keep it, for the confirmation field.
   */
  async newPassword(site: string, email: string): Promise<{ entry: VaultEntry; created: boolean }> {
    const contents = await this.#read();
    const existing = contents.sites[site];
    if (existing?.resetting) return { entry: bare(existing), created: false };
    const fixed = contents.fixed?.password;
    const password = fixed && fixed !== existing?.password ? fixed : this.#fresh(contents);
    const now = this.#now().toISOString();
    const entry: StoredEntry = { email: existing?.email ?? email, password, created: existing?.created ?? now, resetting: now };
    await this.#write({ ...contents, sites: { ...contents.sites, [site]: entry } });
    return { entry: bare(entry), created: true };
  }

  #fresh(contents: Contents): string {
    const taken = new Set([...Object.values(contents.sites), ...(contents.fixed ? [contents.fixed] : [])].map((e) => e.password));
    let password = generatePassword();
    while (taken.has(password)) password = generatePassword();
    return password;
  }

  /** the user's own password for one site (an account they made or reset by hand), replacing what the vault had. */
  async set(site: string, email: string, password: string): Promise<void> {
    checkPassword(password);
    const contents = await this.#read();
    const now = this.#now().toISOString();
    // The user made or reset the account themselves: the site takes this password.
    await this.#write({ ...contents, sites: { ...contents.sites, [site]: { email, password, created: now, confirmed: now } } });
  }

  /** the user's fixed password: every site without an entry signs up with it from now on. */
  async setDefault(email: string, password: string): Promise<void> {
    checkPassword(password);
    const contents = await this.#read();
    await this.#write({ ...contents, fixed: { email, password, created: this.#now().toISOString() } });
  }

  /** The sites with an entry, and whether a fixed password is set; never a password. */
  async list(): Promise<{ sites: { site: string; email: string; created: string }[]; fixed: VaultEntry | null }> {
    const contents = await this.#read();
    return {
      sites: Object.entries(contents.sites).map(([site, e]) => ({ site, email: e.email, created: e.created })),
      fixed: contents.fixed ? { email: contents.fixed.email, created: contents.fixed.created } : null,
    };
  }

  /** The site's password, for typing into the browser only. */
  async password(site: string): Promise<string> {
    const stored = (await this.#read()).sites[site];
    if (!stored) throw new AccountsError(`The vault has no entry for ${site}.`);
    return stored.password;
  }

  /** Every password in the vault, for the browser proxy to remove from responses. */
  async secrets(): Promise<string[]> {
    const contents = await this.#read();
    return [...Object.values(contents.sites), ...(contents.fixed ? [contents.fixed] : [])].map((e) => e.password);
  }

  async #read(): Promise<Contents> {
    const identity = this.#key();
    if (!existsSync(this.#path)) return { sites: {}, fixed: null };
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
    const stored = (raw: unknown, name: string): StoredEntry => {
      const e = raw as Partial<StoredEntry> | null;
      if (typeof e?.email !== "string" || typeof e.password !== "string" || typeof e.created !== "string") {
        throw new AccountsError(`The vault ${this.#path} is invalid: the entry for ${name} needs email, password and created.`);
      }
      const optional = (key: "confirmed" | "resetting"): Partial<StoredEntry> => (typeof e[key] === "string" ? { [key]: e[key] } : {});
      return { email: e.email, password: e.password, created: e.created, ...optional("confirmed"), ...optional("resetting") };
    };
    const entries: Record<string, StoredEntry> = {};
    for (const [site, raw] of Object.entries(sites)) entries[site] = stored(raw, site);
    const fixed = (doc as { default?: unknown } | null)?.default;
    return { sites: entries, fixed: fixed == null ? null : stored(fixed, "default") };
  }

  async #write(contents: Contents): Promise<void> {
    const encrypter = new Encrypter();
    encrypter.addRecipient(await identityToRecipient(this.#key()));
    const sorted = Object.fromEntries(Object.entries(contents.sites).sort(([a], [b]) => a.localeCompare(b)));
    const data = await encrypter.encrypt(stringify(contents.fixed ? { default: contents.fixed, sites: sorted } : { sites: sorted }));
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
