// What every init step shares: the Wizard (context, prompter, process environment), saving
// settings, path display, and the Keychain-backed secret prompt.

import { isAbsolute, resolve } from "node:path";
import { type Context, refresh, settingsOf } from "../context.ts";
import { DEFINITIONS } from "../../settings/definitions.ts";
import { fromText } from "../../settings/files.ts";
import { SettingsError } from "../../settings/store.ts";
import { expandHome, homePath } from "../envfile.ts";
import type { Prompter } from "../prompter.ts";
import { SERVICES } from "../system.ts";

export interface Wizard {
  ctx: Context;
  p: Prompter;
  processEnv: Record<string, string | undefined>;
}

/**
 * Saves environment-variable settings: into the settings when the data directory exists, else (the
 * agent is chosen before it is made) into autopilot.env, which the first start imports; keys no
 * setting holds (AUTOPILOT_DATA) always go to autopilot.env. A null value resets the setting or
 * comments the key out.
 */
export function saveEnv(w: Wizard, values: Record<string, string | null>): void {
  const store = settingsOf(w.ctx);
  const edit: { set: Record<string, unknown>; reset: string[] } = { set: {}, reset: [] };
  for (const [k, v] of Object.entries(values)) {
    const def = DEFINITIONS.find((d) => d.env === k);
    if (store && def) {
      if (v === null) edit.reset.push(def.key);
      else edit.set[def.key] = fromText(def, v);
    } else if (store && /^AUTOPILOT_LISA_/.test(k)) {
      // The older names are not settings: only a file can still hold them.
      w.ctx.envFile.unset(k);
    } else v === null ? w.ctx.envFile.unset(k) : w.ctx.envFile.set(k, v);
  }
  if (store) {
    try {
      store.apply(edit, "init");
    } catch (error) {
      throw error instanceof SettingsError ? new Error(error.message) : error;
    }
  }
  w.ctx.envFile.save();
  w.ctx = refresh(w.ctx, w.processEnv);
}

export function absolute(w: Wizard, path: string): string {
  const expanded = expandHome(path.trim(), w.ctx.system.home);
  return isAbsolute(expanded) ? expanded : resolve(w.ctx.root, expanded);
}

export function shown(w: Wizard, path: string): string {
  return homePath(path, w.ctx.system.home);
}

export function email(v: string): string | undefined {
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? undefined : "Not an email address.";
}

export async function localKey(w: Wizard): Promise<string> {
  await w.ctx.system.keychain.set(SERVICES.model, "otium model API key (local server, no real key)", "local");
  w.p.log("info", "A local server needs no key: stored the placeholder \"local\" in the Keychain.");
  return "local";
}

/** The secret from the Keychain, or a masked prompt that stores the answer there; `fresh` skips the stored one. */
export async function storedSecret(w: Wizard, service: string, what: string, note?: string, fresh = false): Promise<string> {
  const { ctx, p } = w;
  const stored = fresh ? null : await ctx.system.keychain.get(service);
  if (stored && (await p.confirm({ message: `Keep the ${what} stored in the Keychain?` }))) return stored;
  if (note) p.note(note, what[0]!.toUpperCase() + what.slice(1));
  const value = await p.secret({ message: `Paste the ${what} (hidden)` });
  await ctx.system.keychain.set(service, `otium ${what}`, value);
  p.log("success", `Stored in the Keychain as ${service}.`);
  return value;
}

/** Returns false to choose the mailbox again. */

export async function install(w: Wizard, command: string, args: string[]): Promise<void> {
  w.p.log("info", `$ ${command} ${args.join(" ")}`);
  const code = await w.ctx.system.interactive(command, args, { cwd: w.ctx.root });
  if (code !== 0) w.p.log("error", `${command} exited with ${code}.`);
}
