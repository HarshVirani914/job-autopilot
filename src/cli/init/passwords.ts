// Init step "passwords": the vault key and the portal password the pipeline uses for
// accounts it creates. Never prints or stores a secret outside the Keychain and the vault.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { mailProvider } from "../context.ts";
import { SERVICES } from "../system.ts";
import { YamlFile } from "../yamlfile.ts";
import type { Wizard } from "./shared.ts";

/** Makes the vault key if missing and stores the portal password; needs age installed. */
export async function stepPasswords(w: Wizard): Promise<void> {
  const { ctx, p } = w;
  if (!(await ctx.system.keychain.has(SERVICES.vault))) {
    if (!ctx.system.which("age-keygen")) {
      p.log("error", "age is not installed (brew install age): run `otium init passwords` after installing it.");
      return;
    }
    p.log("info", "Making the vault key: portal passwords are kept encrypted with it in runs/vault.age.");
    const code = await ctx.system.interactive("bash", ["scripts/keychain-setup.sh", "vault"], { cwd: ctx.root });
    if (code !== 0) {
      p.log("error", "The vault key was not made.");
      return;
    }
  } else p.log("success", "The vault key is in the Keychain.");
  if (mailProvider(ctx.env) === "none") return;
  const address = new YamlFile(ctx.paths.pipelinePath).str(["accounts", "address"]);
  const vaultExists = existsSync(join(ctx.root, "runs", "vault.age"));
  p.note(
    [
      `The agent signs up on company portals as ${address} with one password of yours.`,
      "Pick one you use nowhere else. It is stored encrypted and typed into the portal for you;",
      "the agent never sees it. `scripts/otium.sh vault` shows the accounts made.",
    ].join("\n"),
    "Portal password",
  );
  if (!(await p.confirm({ message: vaultExists ? "Set a new portal password (replaces the current one)?" : "Set the portal password now?", initial: !vaultExists }))) return;
  const code = await ctx.system.interactive("bash", ["scripts/otium.sh", "vault", "set-default", "--email", address], { cwd: ctx.root });
  if (code === 0) p.log("success", "Portal password saved in the vault.");
  else p.log("error", "The portal password was not saved; run `otium init passwords` to try again.");
}

// --- Notifications and nightly runs ---------------------------------------------------------
