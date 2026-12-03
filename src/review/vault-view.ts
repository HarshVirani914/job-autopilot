// The Vault page of the review UI: the portal accounts the agent made, with their login email, and each
// password on request, so the user can sign in to a portal themselves. The review server holds no vault
// key: it reads it from the Keychain at the moment the user asks and drops it again. The list never
// carries a password; one is sent only for a POST naming its site, guarded like every other action by the
// server's cross-site check. The agent's browser cannot open the review UI (src/boards/guard.ts), and the
// browser proxy removes every vault password from what the agent sees in any case.

import { execFileSync } from "node:child_process";

import { AccountsError, Vault } from "../accounts/vault.ts";
import { ReviewError } from "./error.ts";

export interface VaultAccess {
  /** The encrypted vault, runs/vault.age. */
  path: string;
  /** The age identity, read when asked; null when there is none. */
  key: () => string | null;
}

export interface VaultAccountsView {
  location: string;
  /** The fixed password every new site signs up with, when the user set one (never the password). */
  fixed: { email: string; created: string } | null;
  sites: { site: string; email: string; created: string; confirmed: string | null }[];
}

/** Reads the vault key from the login Keychain, as the launcher's vault command does. */
export function keychainVaultKey(): string | null {
  return keychainSecret("otium.vault");
}

/** Reads one secret from the login Keychain when it is needed, never keeping it; null when it is not stored. */
export function keychainSecret(service: string): string | null {
  try {
    const key = execFileSync("security", ["find-generic-password", "-a", process.env["USER"] ?? "", "-s", service, "-w"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    }).trim();
    return key || null;
  } catch {
    return null;
  }
}

function open(access: VaultAccess | null): Vault {
  const key = access?.key() ?? null;
  if (!access || !key) {
    throw new ReviewError(503, "No vault key: store it with scripts/keychain-setup.sh vault, or open the vault with otium vault.");
  }
  return new Vault(access.path, key, () => new Date());
}

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof AccountsError) throw new ReviewError(error.message.includes("no entry") ? 404 : 503, error.message);
    throw error;
  }
}

/** The accounts, newest first, without any password. */
export async function vaultAccounts(access: VaultAccess | null): Promise<VaultAccountsView> {
  const vault = open(access);
  return guarded(async () => {
    const { sites, fixed } = await vault.list();
    const rows = await Promise.all(
      sites.map(async (s) => ({ ...s, confirmed: (await vault.entry(s.site))?.confirmed ?? null })),
    );
    rows.sort((a, b) => b.created.localeCompare(a.created) || a.site.localeCompare(b.site));
    return { location: access?.path ?? "", fixed: fixed ? { email: fixed.email, created: fixed.created } : null, sites: rows };
  });
}

/**
 * The user changes a site's login (the email the account really uses, its password, or both):
 * what they set by hand on the portal, so the agent signs in with it from its next
 * fill_password. A blank password keeps the stored one.
 */
export async function vaultUpdate(
  access: VaultAccess | null,
  body: Record<string, unknown>,
): Promise<{ site: string; email: string; passwordChanged: boolean }> {
  const { site, email, password } = body;
  if (typeof site !== "string" || site.trim() === "") throw new ReviewError(400, "site is the portal's host, for example turck.wd3.myworkdayjobs.com.");
  if (typeof email !== "string" || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim())) throw new ReviewError(400, "email must be an email address.");
  if (password !== undefined && password !== null && typeof password !== "string") throw new ReviewError(400, "password is text.");
  const vault = open(access);
  return guarded(async () => {
    const entry = await vault.entry(site);
    if (!entry) throw new ReviewError(404, `The vault has no account for ${site}.`);
    const next = typeof password === "string" && password !== "" ? password : await vault.password(site);
    try {
      await vault.set(site, email.trim(), next);
    } catch (error) {
      if (error instanceof AccountsError) throw new ReviewError(400, error.message);
      throw error;
    }
    return { site, email: email.trim(), passwordChanged: next !== "" && typeof password === "string" && password !== "" };
  });
}

/** One site's login: its email and password, for the user to sign in with. */
export async function vaultLogin(access: VaultAccess | null, site: unknown): Promise<{ site: string; email: string; password: string }> {
  if (typeof site !== "string" || site.trim() === "") throw new ReviewError(400, "site is the portal's host, for example turck.wd3.myworkdayjobs.com.");
  const vault = open(access);
  return guarded(async () => {
    const entry = await vault.entry(site);
    if (!entry) throw new ReviewError(404, `The vault has no account for ${site}.`);
    return { site, email: entry.email, password: await vault.password(site) };
  });
}

/** How the user opens the vault from a terminal; it holds no secret. */
export const VAULT_VIEW = {
  command: "otium vault",
  location: "runs/vault.age in the otium folder",
  note: "The Vault page lists the accounts and shows a password when you ask, reading the key from your Keychain only then. The command decrypts it on your Mac too and prints each site's login email and password in your terminal.",
} as const;
