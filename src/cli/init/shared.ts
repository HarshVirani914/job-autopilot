// What every init step shares: the Wizard (context, prompter, process environment), saving
// settings to autopilot.env, path display, and the Keychain-backed secret prompt.

import { isAbsolute, resolve } from "node:path";
import { type Context, refresh } from "../context.ts";
import { expandHome, homePath } from "../envfile.ts";
import type { Prompter } from "../prompter.ts";
import { SERVICES } from "../system.ts";

export interface Wizard {
  ctx: Context;
  p: Prompter;
  processEnv: Record<string, string | undefined>;
}

/** Sets keys in autopilot.env; a null value comments the key out. */
export function saveEnv(w: Wizard, values: Record<string, string | null>): void {
  for (const [k, v] of Object.entries(values)) v === null ? w.ctx.envFile.unset(k) : w.ctx.envFile.set(k, v);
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
