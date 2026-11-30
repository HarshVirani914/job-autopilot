// The secrets Otium keeps in the macOS Keychain: the model key, the mailbox password or key, the
// vault key and the pipeline token. A write-only surface: set, has, delete and rotate, with no way
// to read one back, for the dashboard and the CLI (the services read them from the Keychain
// themselves). Owns the list of secrets and what each allows; the Keychain write is System.keychain.

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";

import { SERVICES, type System } from "../cli/system.ts";

export interface SecretDef {
  id: string;
  service: string;
  label: string;
  /** What it is for, as the dashboard shows it. */
  about: string;
  /** The user types it in (set); otherwise Otium makes it (rotate) or a script does (the vault key). */
  typed: boolean;
  /** Otium makes a new one on request: only for a secret nothing else depends on. */
  rotatable: boolean;
  /** What the user must do after it changes. */
  after: string;
}

export const SECRETS: readonly SecretDef[] = [
  { id: "model-key", service: SERVICES.model, label: "Model key", about: "Signs in to the model endpoint.", typed: true, rotatable: false, after: "Takes effect when the services restart." },
  { id: "imap-password", service: SERVICES.imap, label: "Mailbox password (IMAP)", about: "Reads the portal accounts' mail. Gmail needs an app password.", typed: true, rotatable: false, after: "Takes effect when the services restart." },
  { id: "mailflare-key", service: SERVICES.mailflare, label: "Mailflare key", about: "Reads the portal accounts' mail through Mailflare.", typed: true, rotatable: false, after: "Takes effect when the services restart." },
  { id: "vault-key", service: SERVICES.vault, label: "Vault key", about: "Opens the vault of portal passwords (runs/vault.age). Made by scripts/keychain-setup.sh vault; replacing it would lock the vault.", typed: false, rotatable: false, after: "" },
  {
    id: "pipeline-token",
    service: SERVICES.pipelineToken,
    label: "Pipeline token",
    about: "Lets an agent call the pipeline. Made once and kept, so the Hermes gateway keeps working across restarts.",
    typed: false,
    rotatable: true,
    after: "Restart the stack (otium stop, then otium start), then the Hermes gateway once: it keeps the token it first read and is refused until it restarts. Agents you connected by hand need the new token too.",
  },
];

export type SecretStatus = "stored" | "missing";

/** A secret was refused: an unknown one, or an action it does not allow. */
export class SecretError extends Error {}

function find(id: string): SecretDef {
  const def = SECRETS.find((s) => s.id === id);
  if (!def) throw new SecretError(`${id} is no secret. They are: ${SECRETS.map((s) => s.id).join(", ")}.`);
  return def;
}

const TOKEN = /^[0-9a-f]{64}$/;

export class Secrets {
  readonly #system: System;

  constructor(system: System) {
    this.#system = system;
  }

  /** Whether each secret is stored: never its value. */
  async status(): Promise<{ id: string; label: string; about: string; status: SecretStatus; typed: boolean; rotatable: boolean }[]> {
    return Promise.all(SECRETS.map(async (s) => ({ id: s.id, label: s.label, about: s.about, typed: s.typed, rotatable: s.rotatable, status: ((await this.has(s.id)) ? "stored" : "missing") as SecretStatus })));
  }

  async has(id: string): Promise<boolean> {
    return this.#system.keychain.has(find(id).service);
  }

  /** Stores a secret the user types; refuses one Otium or a script makes. Returns what to do next. */
  async set(id: string, value: string): Promise<string> {
    const def = find(id);
    if (!def.typed) throw new SecretError(`${def.label} is not typed in: ${def.rotatable ? "rotate it" : "scripts/keychain-setup.sh makes it"}.`);
    const v = value.trim();
    if (v === "" || /[\n\r\x00]/.test(v)) throw new SecretError(`${def.label} needs a value on one line.`);
    await this.#system.keychain.set(def.service, `otium ${def.label.toLowerCase()}`, v);
    return def.after;
  }

  /** Forgets a secret; refuses the vault key, which opens a vault that stays a file. Does nothing when it is not stored. */
  async delete(id: string): Promise<string> {
    const def = find(id);
    if (id === "vault-key") throw new SecretError("The vault key is not deleted from here: the vault cannot be opened without it.");
    await this.#system.keychain.remove(def.service);
    return def.after;
  }

  /** Makes a new pipeline token and stores it. Returns what to do next: the Hermes gateway must restart once. */
  async rotate(id: string): Promise<string> {
    const def = find(id);
    if (!def.rotatable) throw new SecretError(`${def.label} is not rotated by Otium.`);
    await this.#system.keychain.set(def.service, `otium ${def.label.toLowerCase()}`, randomBytes(32).toString("hex"));
    return def.after;
  }

  /**
   * Makes sure the pipeline token exists: when it is not in the Keychain, takes the one of the
   * 0600 file an earlier version kept (and removes that file once the Keychain holds it), else
   * makes one. Returns how it came to be, or null when it was there already.
   */
  async ensureToken(oldFile: string): Promise<"migrated" | "created" | null> {
    const service = SERVICES.pipelineToken;
    if (await this.#system.keychain.has(service)) return null;
    const old = existsSync(oldFile) ? readFileSync(oldFile, "utf8").trim() : "";
    const token = TOKEN.test(old) ? old : randomBytes(32).toString("hex");
    await this.#system.keychain.set(service, "otium pipeline token", token);
    // The token is in the Keychain now: the file would be a second copy of a secret.
    rmSync(oldFile, { force: true });
    return token === old ? "migrated" : "created";
  }
}
