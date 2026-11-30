// The keys and passwords: stored or missing and nothing more, written through the Keychain on stdin, the
// pipeline token made once and moved in from the older file, and a rotate that says the Hermes gateway
// must restart. The Keychain is the System seam: a fake one here.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadContext } from "../src/cli/context.ts";
import { runSecrets } from "../src/cli/secrets.ts";
import { macSystem, SERVICES, type System } from "../src/cli/system.ts";
import { changeSecret, secretsStatus } from "../src/review/secrets-api.ts";
import { Secrets } from "../src/secrets/secrets.ts";
import { Settings } from "../src/settings/store.ts";

function fakeKeychain() {
  const stored = new Map<string, string>();
  const system: System = {
    ...macSystem(),
    keychain: {
      has: async (s) => stored.has(s),
      get: async (s) => stored.get(s) ?? null,
      set: async (s, _label, v) => void stored.set(s, v),
      remove: async (s) => void stored.delete(s),
    },
  };
  return { stored, system };
}

const cfg = (system: System) => ({ settings: Settings.memory(), env: {}, launchAgents: "", launcher: async () => ({ status: 0, output: "" }), system });

test("a secret typed in is stored, never shown back, and its status is stored or missing", async () => {
  const { stored, system } = fakeKeychain();
  const secrets = new Secrets(system);
  assert.equal((await secretsStatus(cfg(system))).secrets.find((s) => s.id === "model-key")?.status, "missing");
  await secrets.set("model-key", "  sk-live-value \n");
  assert.equal(stored.get(SERVICES.model), "sk-live-value");
  assert.equal(await secrets.has("model-key"), true);
  const view = JSON.stringify(await secretsStatus(cfg(system)));
  assert.ok(!view.includes("sk-live-value"), "the status never carries a value");
  await secrets.delete("model-key");
  assert.equal(await secrets.has("model-key"), false);
  await assert.rejects(secrets.set("model-key", "two\nlines"), /one line/);
  await assert.rejects(secrets.set("nonsense", "x"), /is no secret/);
});

test("the vault key is neither typed in nor deleted, and only the pipeline token is rotated", async () => {
  const { stored, system } = fakeKeychain();
  stored.set(SERVICES.vault, "AGE-SECRET-KEY-1");
  const secrets = new Secrets(system);
  await assert.rejects(secrets.set("vault-key", "x"), /keychain-setup/);
  await assert.rejects(secrets.delete("vault-key"), /vault cannot be opened/);
  await assert.rejects(secrets.rotate("model-key"), /not rotated/);
  assert.equal(stored.get(SERVICES.vault), "AGE-SECRET-KEY-1");
  const note = await secrets.rotate("pipeline-token");
  assert.match(note, /Hermes gateway once/);
  assert.match(stored.get(SERVICES.pipelineToken) ?? "", /^[0-9a-f]{64}$/);
  const first = stored.get(SERVICES.pipelineToken);
  await secrets.rotate("pipeline-token");
  assert.notEqual(stored.get(SERVICES.pipelineToken), first);
});

test("the dashboard's actions answer what to do next, and a refused one is a 400", async () => {
  const { stored, system } = fakeKeychain();
  const c = cfg(system);
  assert.match((await changeSecret(c, "set", { id: "imap-password", value: "pw" })).message, /services restart/);
  assert.equal(stored.get(SERVICES.imap), "pw");
  assert.match((await changeSecret(c, "rotate", { id: "pipeline-token" })).message, /Hermes gateway/);
  await assert.rejects(changeSecret(c, "set", { id: "vault-key", value: "x" }), /keychain-setup/);
  await assert.rejects(changeSecret(c, "set", { value: "x" }), /id names the secret/);
});

test("the pipeline token is made once, kept, and moved in from the 0600 file of an earlier version", async () => {
  const dir = mkdtempSync(join(tmpdir(), "otium-token-"));
  const file = join(dir, "pipeline.token");
  const { stored, system } = fakeKeychain();
  const secrets = new Secrets(system);

  assert.equal(await secrets.ensureToken(file), "created");
  const made = stored.get(SERVICES.pipelineToken);
  assert.match(made ?? "", /^[0-9a-f]{64}$/);
  assert.equal(await secrets.ensureToken(file), null, "once made it is kept");
  assert.equal(stored.get(SERVICES.pipelineToken), made);

  stored.clear();
  mkdirSync(dir, { recursive: true });
  const old = "ab".repeat(32);
  writeFileSync(file, `${old}\n`, { mode: 0o600 });
  assert.equal(await secrets.ensureToken(file), "migrated");
  assert.equal(stored.get(SERVICES.pipelineToken), old, "the token Hermes already holds is the one kept");
  assert.ok(!existsSync(file), "the file is gone: a second copy of a secret");
});

test("otium secrets status and set never print a value; set reads it from the prompt", async () => {
  const { stored, system } = fakeKeychain();
  const root = mkdtempSync(join(tmpdir(), "otium-cli-secrets-"));
  const ctx = { ...loadContext(root, system, {}), system };
  const out: string[] = [];
  const err: string[] = [];
  const run = (...args: string[]) => runSecrets(args, ctx, async () => "typed-secret", (l) => out.push(l), (l) => err.push(l));
  assert.equal(await run("set", "model-key"), 0);
  assert.equal(stored.get(SERVICES.model), "typed-secret");
  assert.equal(await run("status"), 0);
  assert.ok(out.some((l) => /^stored +model-key/.test(l)) && out.some((l) => /^missing +imap-password/.test(l)));
  assert.ok(![...out, ...err].join("\n").includes("typed-secret"));
  assert.equal(await run("rotate", "pipeline-token"), 0);
  assert.equal(await run("rotate", "model-key"), 1);
  assert.equal(await run("bogus"), 2);
  assert.equal(await run("ensure"), 0);
});
