// The user's passwords for the vault, from the terminal (scripts/autopilot.sh vault ...):
//
//   set-default [--email E]    the fixed password every site without an account yet signs
//                              up with (E defaults to pipeline.yml accounts.address)
//   set SITE [--email E]       one site's own password, for an account the user made or
//                              reset by hand; SITE is the portal's host, as get_account
//                              names it (for example career55.sapsf.eu)
//   list                       the sites with an account and whether a fixed password is
//                              set; never a password
//
// The password comes on stdin (the wrapper reads it without echo), never in argv, and is
// never printed. The vault is read on every tool call, so a running pipeline uses the new
// password from its next fill_password; nothing needs a restart.
//
// AUTOPILOT_VAULT (default runs/vault.age), AUTOPILOT_VAULT_KEY (the age identity) and
// AUTOPILOT_PIPELINE (default pipeline.yml) are read from the environment.

import { dataPaths } from "../config/data-dir.ts";
import { readFileSync } from "node:fs";
import { argv, env, exit, stderr, stdout } from "node:process";

import { loadPipelineConfig } from "../pacing/config.ts";
import { AccountsError, Vault } from "./vault.ts";

function fail(message: string): never {
  stderr.write(`vault: ${message}\n`);
  exit(1);
}

const [command, ...rest] = argv.slice(2);
const vault = new Vault(env["AUTOPILOT_VAULT"] ?? "runs/vault.age", env["AUTOPILOT_VAULT_KEY"] || null, () => new Date());

function emailArg(args: string[]): string {
  const i = args.indexOf("--email");
  if (i >= 0) {
    const email = args[i + 1];
    if (!email || !/^[^@\s]+@[^@\s]+$/.test(email)) fail("--email needs an email address.");
    return email;
  }
  return loadPipelineConfig(dataPaths(env).pipelinePath).accounts.address;
}

function passwordIn(): string {
  // Only the first line: the wrapper ends it with a newline.
  const password = (readFileSync(0, "utf8").split(/\r?\n/)[0] ?? "").trimEnd();
  if (!password) fail("no password on stdin.");
  return password;
}

try {
  if (command === "set-default") {
    const email = emailArg(rest);
    await vault.setDefault(email, passwordIn());
    stdout.write(`Fixed password set for ${email}: every site without an account yet signs up with it.\n`);
  } else if (command === "set") {
    const site = rest[0];
    if (!site || site.startsWith("--")) fail("set needs the site, for example: vault set career55.sapsf.eu");
    const host = site.replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase();
    const email = emailArg(rest.slice(1));
    await vault.set(host, email, passwordIn());
    stdout.write(`Password set for ${host} (${email}): the agent signs in with it from the next fill_password.\n`);
  } else if (command === "list") {
    const { sites, fixed } = await vault.list();
    stdout.write(fixed ? `Fixed password: set for ${fixed.email} (${fixed.created})\n` : "Fixed password: not set (new sites get a generated one)\n");
    for (const s of sites.sort((a, b) => a.site.localeCompare(b.site))) stdout.write(`  ${s.site}  ${s.email}  ${s.created}\n`);
  } else {
    fail("use set-default, set SITE or list.");
  }
} catch (error) {
  if (error instanceof AccountsError) fail(error.message);
  throw error;
}
