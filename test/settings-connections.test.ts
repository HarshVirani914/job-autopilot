// The model and mailbox settings the dashboard saves and tests: what lands in autopilot.env and
// pipeline.yml, that the key goes to the Keychain and never into a file, and the live checks against
// a fake endpoint and a fake mailbox. The Keychain and the network are the System seam.

import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { macSystem, SERVICES, type System } from "../src/cli/system.ts";
import { listEndpointModels, saveMail, saveModel, secretsView, testMail, testModel } from "../src/review/connections.ts";
import { chosenAgent, type ControlConfig } from "../src/review/control-config.ts";
import { saveSettings, settingsView } from "../src/review/settings.ts";

const REPO = join(import.meta.dirname, "..");

function rig(options: { models?: string[]; chat?: number; mailOk?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "otium-conn-"));
  copyFileSync(join(REPO, "examples/user-data/pipeline.yml"), join(dir, "pipeline.yml"));
  copyFileSync(join(REPO, "search.yml"), join(dir, "search.yml"));
  writeFileSync(join(dir, "autopilot.env"), "AUTOPILOT_LISA_API=https://old.example/v1\nAUTOPILOT_LISA_MODELS=old\n");
  const secrets = new Map<string, string>();
  const calls: string[] = [];
  const real = macSystem();
  const system: System = {
    ...real,
    keychain: {
      has: async (s) => secrets.has(s),
      get: async (s) => secrets.get(s) ?? null,
      set: async (s, _label, v) => void secrets.set(s, v),
      remove: async (s) => void secrets.delete(s),
    },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url} ${String((init?.headers as Record<string, string> | undefined)?.["authorization"])}`);
      if (url.endsWith("/models")) return Response.json({ data: (options.models ?? ["big", "small"]).map((id) => ({ id })) });
      return new Response("{}", { status: options.chat ?? 200 });
    }) as typeof fetch,
    mailSource: (env) => (env["AUTOPILOT_IMAP_PASSWORD"] ? { find: async () => { if (options.mailOk === false) throw new Error("login refused"); return []; } } as never : null),
  };
  const cfg: ControlConfig = {
    searchPath: join(dir, "search.yml"),
    pipelinePath: join(dir, "pipeline.yml"),
    envFile: join(dir, "autopilot.env"),
    env: {},
    launchAgents: dir,
    launcher: async () => ({ status: 0, output: "" }),
    system,
  };
  return { cfg, secrets, calls, dir };
}

test("saving the model writes the new names, drops the old ones and keeps the key out of the file", async () => {
  const { cfg, secrets, dir } = rig();
  await saveModel(cfg, { api: "https://models.example/v1/", models: ["big", "small", "big"], visionModels: ["see"], key: "sk-secret-value" });
  const file = readFileSync(join(dir, "autopilot.env"), "utf8");
  assert.match(file, /^AUTOPILOT_MODEL_API=https:\/\/models\.example\/v1$/m);
  assert.match(file, /^AUTOPILOT_MODEL_MODELS=big,small$/m);
  assert.match(file, /^AUTOPILOT_MODEL_VISION_MODELS=see$/m);
  assert.match(file, /^# AUTOPILOT_LISA_API=/m, "the older name is commented out");
  assert.ok(!file.includes("sk-secret-value"), "no secret in the file");
  assert.equal(secrets.get(SERVICES.model), "sk-secret-value");
  assert.deepEqual(await secretsView(cfg), { modelKey: true, imapPassword: false, mailflareKey: false });
  const view = settingsView(cfg);
  assert.deepEqual([view.model.api, view.model.models, view.model.visionModels], ["https://models.example/v1", ["big", "small"], ["see"]]);

  await assert.rejects(saveModel(cfg, { api: "ftp://nope" }), /http/);
  await assert.rejects(saveModel(cfg, { models: [] }), /at least one/);
});

test("listing and testing a model use the typed key, else the stored one, and report a refusal", async () => {
  const { cfg, calls } = rig();
  const listed = await listEndpointModels(cfg, { api: "https://models.example/v1", key: "typed-key" });
  assert.deepEqual(listed.models, ["big", "small"]);
  assert.match(calls[0] ?? "", /Bearer typed-key/);

  await assert.rejects(listEndpointModels(cfg, { api: "https://models.example/v1" }), /needs a key/);
  await saveModel(cfg, { api: "https://models.example/v1", models: ["big"], key: "stored-key" });
  const ping = await testModel(cfg, { api: "https://models.example/v1", model: "big" });
  assert.equal(ping.ok, true);
  assert.match(calls.at(-1) ?? "", /Bearer stored-key/);

  // The stored key is for the saved endpoint only: another server gets no key from this call.
  const before = calls.length;
  await assert.rejects(listEndpointModels(cfg, { api: "https://elsewhere.example/v1" }), /needs a key/);
  await assert.rejects(testModel(cfg, { api: "https://elsewhere.example/v1", model: "big" }), /needs a key/);
  assert.equal(calls.length, before, "nothing was sent to the other server");

  const refused = rig({ chat: 401 });
  const bad = await testModel(refused.cfg, { api: "https://models.example/v1", model: "big", key: "k" });
  assert.deepEqual([bad.ok, /401/.test(bad.error ?? "")], [false, true]);
});

test("saving the mailbox writes the provider and the addresses, and refuses a reserve equal to the address", async () => {
  const { cfg, dir } = rig();
  await saveMail(cfg, { provider: "imap", imapHost: "imap.example.org", imapUser: "me@example.org", imapPort: 993, address: "jobs@example.org", reserve: "alt@example.org" });
  const env = readFileSync(join(dir, "autopilot.env"), "utf8");
  assert.match(env, /^AUTOPILOT_MAIL=imap$/m);
  assert.match(env, /^AUTOPILOT_IMAP_HOST=imap\.example\.org$/m);
  const view = settingsView(cfg);
  assert.deepEqual([view.mail.provider, view.mail.address, view.mail.reserve, view.mail.imapUser], ["imap", "jobs@example.org", "alt@example.org", "me@example.org"]);

  await assert.rejects(saveMail(cfg, { reserve: "jobs@example.org" }), /reserve must differ/);
  assert.equal(settingsView(cfg).mail.reserve, "alt@example.org", "the refused change left the file alone");
  await saveMail(cfg, { provider: "none", address: "" });
  assert.equal(settingsView(cfg).mail.address, null);
});

test("the mailbox test signs in with the stored password and says why it fails", async () => {
  const ok = rig();
  await saveMail(ok.cfg, { provider: "imap", imapHost: "h", imapUser: "u@example.org", address: "jobs@example.org" });
  assert.match((await testMail(ok.cfg)).error ?? "", /otium init mail/, "no password stored yet");
  ok.secrets.set(SERVICES.imap, "pw");
  assert.deepEqual(await testMail(ok.cfg), { ok: true, error: null });

  const bad = rig({ mailOk: false });
  await saveMail(bad.cfg, { provider: "imap", imapHost: "h", imapUser: "u@example.org", address: "jobs@example.org" });
  bad.secrets.set(SERVICES.imap, "pw");
  assert.deepEqual(await testMail(bad.cfg), { ok: false, error: "login refused" });
});

test("naming another server drops the secret stored for the old one, so it is never sent there", async () => {
  const { cfg, secrets, calls } = rig();
  secrets.set(SERVICES.model, "old-key");
  secrets.set(SERVICES.imap, "pw");
  secrets.set(SERVICES.mailflare, "flare-key");
  await saveModel(cfg, { api: "https://one.example/v1", models: ["m"], key: "key-one" });
  assert.equal(secrets.get(SERVICES.model), "key-one");
  await saveModel(cfg, { models: ["m", "n"] });
  assert.equal(secrets.get(SERVICES.model), "key-one", "the same endpoint keeps its key");
  await saveModel(cfg, { api: "https://one.example/v1/" });
  assert.equal(secrets.get(SERVICES.model), "key-one", "a trailing slash is the same server");
  await saveModel(cfg, { api: "https://two.example/v1" });
  assert.equal(secrets.has(SERVICES.model), false, "another endpoint without a typed key loses the old key");
  assert.equal(calls.length, 0);

  await saveMail(cfg, { provider: "imap", imapHost: "imap.example.org", imapUser: "me@example.org", imapPort: 993 });
  assert.equal(secrets.has(SERVICES.imap), false, "the first server saved replaces what was stored before");
  secrets.set(SERVICES.imap, "pw");
  await saveMail(cfg, { imapHost: "IMAP.example.org", imapPort: 993, address: "jobs@example.org" });
  assert.equal(secrets.get(SERVICES.imap), "pw", "the same server keeps the password");
  await saveMail(cfg, { imapHost: "imap.evil.example" });
  assert.equal(secrets.has(SERVICES.imap), false, "another server drops it");
  await assert.rejects(saveMail(cfg, { imapPort: 0 }), /1 to 65535/);
  await assert.rejects(saveMail(cfg, { imapPort: 70000 }), /1 to 65535/);

  await saveMail(cfg, { mailflareUrl: "https://flare.example/mcp" });
  assert.equal(secrets.has(SERVICES.mailflare), false);
});

test("a value with a line break or a space in an address is refused before anything is written or forgotten", async () => {
  const { cfg, secrets, dir } = rig();
  secrets.set(SERVICES.model, "k");
  secrets.set(SERVICES.imap, "pw");
  const before = readFileSync(join(dir, "autopilot.env"), "utf8");
  await assert.rejects(saveModel(cfg, { api: "https://one.example/v1\nAUTOPILOT_AGENT=evil" }), /http|line break|control/);
  await assert.rejects(saveModel(cfg, { api: "https://one.example/ v1" }), /http/);
  await assert.rejects(saveModel(cfg, { models: ["a\nB=c"] }), /line break/);
  await assert.rejects(saveMail(cfg, { imapHost: "imap.example.org\nAUTOPILOT_MAIL=none" }), /line break/);
  assert.equal(readFileSync(join(dir, "autopilot.env"), "utf8"), before, "the file is untouched");
  assert.equal(secrets.get(SERVICES.model), "k");
  assert.equal(secrets.get(SERVICES.imap), "pw");
});

test("a saved agent and model replace the value the service started with", async () => {
  // The launcher puts autopilot.env into the service's environment, and the environment wins.
  const { cfg } = rig();
  cfg.env = { AUTOPILOT_AGENT: "hermes", AUTOPILOT_MODEL_API: "https://old.example/v1" };
  saveSettings(cfg, { agent: "claude" });
  assert.equal(settingsView(cfg).agent.kind, "claude");
  assert.equal(chosenAgent(cfg.envFile, cfg.env).kind, "claude", "the next start uses it");
  await saveModel(cfg, { api: "https://new.example/v1" });
  assert.equal(settingsView(cfg).model.api, "https://new.example/v1");
});

test("exclusions and the timezone save with the other search and night settings", () => {
  const { cfg } = rig();
  saveSettings(cfg, { search: { exclusions: ["Senior", " Java ", "Senior"] }, pipeline: { timezone: "Europe/London" } });
  const view = settingsView(cfg);
  assert.deepEqual(view.search.exclusions, ["Senior", "Java"]);
  assert.equal(view.pipeline.timezone, "Europe/London");
  assert.throws(() => saveSettings(cfg, { pipeline: { timezone: "Not/AZone" } }), /timezone|invalid/i);
});
