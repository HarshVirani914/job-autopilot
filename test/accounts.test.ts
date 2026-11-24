// Issue #23: the vault, ATS accounts and verification mail, through the pipeline
// server's tools and its browser proxy. The test plays the applying agent on a Workday
// job of the mock application site: it works the browser (a fake Playwright MCP that
// keeps one page) through the proxy, as the agent harness does, and creates and
// verifies the account on the mock site with what the tools typed and returned. The
// verification mail is read through a fake Mailflare server over the mock site's
// mailbox. Checked: no tool result, browser answer the agent reads, or server log ever
// holds a vault password; each site gets its own password; only mail from the expected
// sender to the account address inside the window is read; the CV and letter keep
// The user's own address.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { Decrypter, generateX25519Identity } from "age-encryption";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { parse } from "yaml";

import { startMockSite, type MockSite } from "../src/mock-site/server.ts";
import { applyingRun, refused, tempDir, type Handed } from "./applying-kit.ts";
import { DiscoveryKit, NOW } from "./discovery-kit.ts";
import { FakeBrowser } from "./fake-browser.ts";
import { FakeMailflare } from "./fake-mailflare.ts";
import type { ToolResult } from "./harness.ts";
import { Browser } from "./mock-browser.ts";

const VAULT_CLI = new URL("../src/accounts/vault-cli.ts", import.meta.url).pathname;
const ADDRESS = "jobs@autopilot.test";
const RESERVE = "jobs2@autopilot.test";
const OWN_ADDRESS = "alex@personal.example";
const WORKDAY = "/workday/mockcorp/External";
const MINUTE = 60_000;
const at = (offsetMinutes: number): string => new Date(Date.parse(NOW) + offsetMinutes * MINUTE).toISOString();

const kit = new DiscoveryKit();
const fake = new FakeBrowser();
let site: MockSite;
let mailflare: FakeMailflare;
let key: string;

before(async () => {
  await kit.before();
  // The mock site's clock is the server's, so the mail it sends falls inside the window.
  site = await startMockSite({ now: () => new Date(NOW) });
  await fake.start();
  mailflare = new FakeMailflare(site.mailbox, [ADDRESS, RESERVE]);
  await mailflare.start();
  key = await generateX25519Identity();
});
after(async () => {
  await mailflare.close();
  await fake.close();
  await site.close();
  await kit.after();
});
afterEach(async () => {
  site.reset();
  fake.reset();
  mailflare.reset();
  await kit.afterEach();
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface Run {
  vault: string;
  proxy: string;
  resumes: string;
  root: string;
  job: NonNullable<Handed["job"]>;
  letter: unknown;
}

/** A Workday run in phase applying with job 2001 handed to agent "browser", the vault empty. */
async function workdayJob(t: TestContext, accounts: { address: string; reserve?: string | null } = { address: ADDRESS, reserve: RESERVE }): Promise<Run> {
  const root = tempDir(t, "autopilot-accounts-");
  const pipeline = join(root, "pipeline.yml");
  writeFileSync(pipeline, `run_window:\n  enabled: false\naccounts:\n  address: ${accounts.address}\n  reserve: ${accounts.reserve ?? "null"}\n`);
  const port = await freePort();
  const vault = join(root, "vault", "vault.age");
  const { resumes } = await applyingRun(t, kit, {
    env: {
      AUTOPILOT_WORKDAY_BOARDS: `${site.url}/workday/mockcorp`,
      AUTOPILOT_PIPELINE: pipeline,
      AUTOPILOT_VAULT: vault,
      AUTOPILOT_VAULT_KEY: key,
      AUTOPILOT_BROWSER_UPSTREAM: fake.origin,
      AUTOPILOT_BROWSER_PROXY: `127.0.0.1:${port}`,
      MAILFLARE_MCP_URL: mailflare.url,
      MAILFLARE_MCP_KEY: mailflare.key,
      AUTOPILOT_WORKDAY_MAIL_FROM: "@myworkday.mock",
    },
    discover: () => kit.discoverFrom({ system: "workday", board: "https://mockcorp.wd3.myworkdayjobs.com/External" }),
    jobs: 1,
  });
  const handed = (await kit.ok("next_application", { agent: "browser" })) as unknown as Handed;
  assert.ok(handed.job);
  return { vault, proxy: `http://127.0.0.1:${port}/mcp`, resumes, root, job: handed.job, letter: handed.staging?.letter ?? null };
}

/** The applying agent's own Playwright MCP client, connected through the browser proxy. */
async function agentBrowser(t: TestContext, proxy: string) {
  const client = new Client({ name: "agent", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(proxy)));
  t.after(() => client.close());
  return async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
    const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
    return res.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
  };
}

async function vaultSites(path: string): Promise<Record<string, { email: string; password: string; created: string }>> {
  const d = new Decrypter();
  d.addIdentity(key);
  return (parse(await d.decrypt(readFileSync(path), "text")) as { sites: Record<string, { email: string; password: string; created: string }> }).sites;
}

/** Every file under `dir`, read as text. */
function allText(dir: string): string {
  let out = "";
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const path = join(dir, name);
    if (statSync(path).isFile()) out += readFileSync(path, "latin1");
  }
  return out;
}

describe("vault and ATS accounts", () => {
  test("a Workday account is created with the dedicated address and verified, and no password ever reaches the agent or the log", async (t) => {
    const run = await workdayJob(t);
    const browser = await agentBrowser(t, run.proxy);
    const seen: string[] = [];
    const call = async (name: string, args: Record<string, unknown>): Promise<ToolResult> => {
      const res = await kit.h.call(name, { agent: "browser", job_id: run.job.id, ...args });
      seen.push(res.text);
      return res;
    };
    const ok = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
      const res = await call(name, args);
      assert.equal(res.isError, false, res.text);
      return res.data;
    };

    // The agent opens the sign-in page; the site is its host, the job's own.
    const host = new URL(site.url).host;
    seen.push(await browser("browser_navigate", { url: `${site.url}${WORKDAY}/login` }));
    assert.deepEqual(await ok("get_account"), { site: host, email: ADDRESS, exists: false, created: null, confirmed: false, reserve: false, reserveAvailable: true });

    // Password and confirm-password: the same new password, typed, never returned.
    fake.focus("password", "Password");
    assert.deepEqual(await ok("fill_password"), { site: host, email: ADDRESS, created: true });
    fake.focus("password", "Verify Password");
    assert.deepEqual(await ok("fill_password"), { site: host, email: ADDRESS, created: false });
    const sites = await vaultSites(run.vault);
    const entry = sites[host];
    assert.ok(entry);
    assert.equal(entry.email, ADDRESS);
    assert.equal(entry.created, NOW);
    assert.equal(entry.password.length, 16);
    assert.match(entry.password, /[A-Z]/);
    assert.match(entry.password, /[a-z]/);
    assert.match(entry.password, /\d/);
    assert.match(entry.password, /[^A-Za-z\d]/);
    assert.deepEqual(
      fake.fields.map((f) => f.value),
      [entry.password, entry.password],
    );

    // What the agent reads of the page through the proxy has <secret> in its place.
    const snapshot = await browser("browser_snapshot");
    assert.match(snapshot, /textbox "Verify Password" \[active\] \[ref=e2\]: "?<secret>/);
    seen.push(snapshot);
    assert.equal((await ok("get_account"))["exists"], true);

    // The account is created on the site with that email and password; the site mails
    // the account address. Mail that must not be read lands around it.
    const pages = new Browser(site.url);
    const apply = new URL(run.job.applyUrl).pathname;
    await pages.get(apply);
    const created = await pages.post(`${WORKDAY}/account/create`, { email: ADDRESS, password: entry.password, verify_password: entry.password, return_to: apply });
    assert.ok(created.status < 400, `account created (${created.status})`);
    const noise = [
      site.mailbox.deliver({ from: "attacker@evil.test", to: ADDRESS, subject: "Your code", text: "verification code: 111111\nhttps://evil.test/verify" }),
      site.mailbox.deliver({ from: "no-reply@mockcorp.myworkday.mock", to: ADDRESS, subject: "Old", text: "verification code: 222222", receivedAt: at(-20) }),
      site.mailbox.deliver({ from: "no-reply@mockcorp.myworkday.mock", to: OWN_ADDRESS, subject: "Other box", text: "verification code: 333333" }),
    ];

    const verification = await ok("get_verification", { since: at(-10) });
    assert.equal(verification["site"], host);
    assert.equal(verification["email"], ADDRESS);
    assert.deepEqual(verification["senders"], ["@myworkday.mock"]);
    const mails = verification["mails"] as { receivedAt: string; links: string[]; codes: string[] }[];
    assert.equal(mails.length, 1, JSON.stringify(mails));
    const [mail] = mails;
    assert.ok(mail);
    const [workdayMail] = site.mailbox.search({ to: ADDRESS, from: "@myworkday.mock", since: at(-10) });
    assert.ok(workdayMail);
    const code = /verification code: (\d{6})/.exec(workdayMail.text)?.[1];
    assert.deepEqual(mail.codes, [code]);
    assert.equal(mail.links.length, 1);
    assert.match(mail.links[0] as string, new RegExp(`^${site.url}${"/workday/mockcorp"}/verify\\?token=`));
    assert.deepEqual(mailflare.opened, [workdayMail.id], "only the expected sender's mail to the account address was opened");
    assert.ok(noise.every((m) => !mailflare.opened.includes(m.id)));

    // The code verifies the account, and the vault password signs in.
    const verified = await pages.post(`${WORKDAY}/account/verify`, { email: ADDRESS, code: mail.codes[0] as string, return_to: apply });
    assert.ok(verified.status < 400, `account verified (${verified.status})`);
    const signedIn = await pages.post(`${WORKDAY}/account/signin`, { email: ADDRESS, password: entry.password, return_to: apply });
    assert.equal(signedIn.status, 303);

    // The fake browser named every key it pressed; none of it reached the agent or the log.
    assert.equal(fake.calls.filter((c) => c === "browser_press_key").length, 32);
    for (const text of [...seen, kit.h.stderr]) assert.ok(!text.includes(entry.password), `no password in: ${text.slice(0, 200)}`);

    // The CV and letter the build wrote keep the user's address: the account address is in
    // none of the job's application files, nor in the letter handed to the browser.
    const applications = allText(join(run.resumes, "applications"));
    assert.ok(applications.length > 0, "the build wrote the job's application files");
    assert.ok(!applications.includes(ADDRESS));
    assert.ok(!JSON.stringify(run.letter).includes(ADDRESS));
  });

  test("each site gets its own password, and a blocked address moves to the reserve once", async (t) => {
    const run = await workdayJob(t);
    const browser = await agentBrowser(t, run.proxy);
    const ok = async (name: string): Promise<Record<string, unknown>> => kit.ok(name, { agent: "browser", job_id: run.job.id });

    await browser("browser_navigate", { url: `${site.url}${WORKDAY}/login` });
    fake.focus("password");
    await ok("fill_password");
    // Another tenant of the job's application system is another site.
    await browser("browser_navigate", { url: "https://othercorp.wd3.myworkdayjobs.com/External/login" });
    fake.focus("password");
    assert.deepEqual(await ok("fill_password"), { site: "othercorp.wd3.myworkdayjobs.com", email: ADDRESS, created: true });
    let sites = await vaultSites(run.vault);
    assert.deepEqual(Object.keys(sites).sort(), [new URL(site.url).host, "othercorp.wd3.myworkdayjobs.com"].sort());
    const first = Object.values(sites).map((s) => s.password);
    assert.equal(new Set(first).size, 2);

    // othercorp refuses the address: the reserve gets a new password; a second move is refused.
    assert.deepEqual(await ok("use_reserve_address"), {
      site: "othercorp.wd3.myworkdayjobs.com",
      email: RESERVE,
      exists: true,
      created: NOW,
      confirmed: false,
      reserve: true,
      reserveAvailable: false,
    });
    sites = await vaultSites(run.vault);
    const moved = sites["othercorp.wd3.myworkdayjobs.com"];
    assert.ok(moved);
    assert.equal(moved.email, RESERVE);
    assert.ok(!first.includes(moved.password));
    refused(await kit.h.call("use_reserve_address", { agent: "browser", job_id: run.job.id }), /already uses the reserve address/);
    fake.focus("password");
    assert.deepEqual(await ok("fill_password"), { site: "othercorp.wd3.myworkdayjobs.com", email: RESERVE, created: false });
    assert.equal(fake.focused?.value, moved.password);
  });

  test("The user's fixed password is used for every new site; a site keeps the password it signed up with, and their override for one site wins", async (t) => {
    const run = await workdayJob(t);
    const browser = await agentBrowser(t, run.proxy);
    const ok = async (name: string): Promise<Record<string, unknown>> => kit.ok(name, { agent: "browser", job_id: run.job.id });
    const cli = (args: string[], password: string): void => {
      const r = spawnSync(process.execPath, [VAULT_CLI, ...args], {
        input: `${password}\n`,
        encoding: "utf8",
        env: { PATH: process.env["PATH"] ?? "", AUTOPILOT_VAULT: run.vault, AUTOPILOT_VAULT_KEY: key, AUTOPILOT_PIPELINE: join(run.root, "pipeline.yml") },
      });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(!r.stdout.includes(password) && !r.stderr.includes(password), "the CLI never prints the password");
    };
    const FIXED = "Fixed-Pass-2026!";
    cli(["set-default"], FIXED);

    // A site with no account yet signs up with the fixed password and the account address.
    await browser("browser_navigate", { url: `${site.url}${WORKDAY}/login` });
    fake.focus("password");
    assert.deepEqual(await ok("fill_password"), { site: new URL(site.url).host, email: ADDRESS, created: true });
    assert.equal(fake.focused?.value, FIXED);
    assert.ok(!(await browser("browser_snapshot")).includes(FIXED), "the fixed password is hidden from the agent too");

    // A new fixed password applies to new sites only: the first site keeps the one its account has.
    cli(["set-default"], "Second-Pass-2026?");
    fake.focus("password");
    assert.equal((await ok("fill_password"))["created"], false);
    assert.equal(fake.focused?.value, FIXED);
    await browser("browser_navigate", { url: "https://othercorp.wd3.myworkdayjobs.com/External/login" });
    assert.equal((await ok("get_account"))["exists"], false);
    fake.focus("password");
    assert.equal((await ok("fill_password"))["created"], true);
    assert.equal(fake.focused?.value, "Second-Pass-2026?");

    // The user's own password for one site (an account they made by hand) replaces what the vault had.
    cli(["set", "othercorp.wd3.myworkdayjobs.com", "--email", RESERVE], "Hand-Made-2026#");
    assert.deepEqual(
      { email: (await ok("get_account"))["email"], exists: (await ok("get_account"))["exists"] },
      { email: RESERVE, exists: true },
    );
    fake.focus("password");
    assert.deepEqual(await ok("fill_password"), { site: "othercorp.wd3.myworkdayjobs.com", email: RESERVE, created: false });
    assert.equal(fake.focused?.value, "Hand-Made-2026#");
  });

  test("the account tools refuse another site's page, a field that is not a password field, an old window and another agent", async (t) => {
    const run = await workdayJob(t, { address: ADDRESS, reserve: null });
    const browser = await agentBrowser(t, run.proxy);
    const call = (name: string, args: Record<string, unknown> = {}) => kit.h.call(name, { agent: "browser", job_id: run.job.id, ...args });

    // Before the agent used the browser through the proxy, there is no session to type in.
    refused(await call("fill_password"), /has not used the browser through the pipeline's browser proxy/);

    // A page on another host, even with a password field focused: nothing is typed.
    await browser("browser_navigate", { url: "https://evil.test/login" });
    const evil = fake.focus("password");
    refused(await call("fill_password"), /evil\.test\) is not on job .*'s site/);
    refused(await call("get_verification", { since: NOW }), /is not on job/);
    assert.equal(evil.value, "");

    await browser("browser_navigate", { url: `${site.url}${WORKDAY}/login` });
    const email = fake.focus("email");
    refused(await call("fill_password"), /focused element is not a password field/);
    assert.equal(email.value, "");
    refused(await call("get_verification", { since: NOW }), /no account for/);

    fake.focus("password");
    await kit.ok("fill_password", { agent: "browser", job_id: run.job.id });
    refused(await call("get_verification", { since: at(-31) }), /at most 30 minutes back/);
    refused(await call("get_verification", { since: at(5) }), /in the future/);
    assert.deepEqual((await kit.ok("get_verification", { agent: "browser", job_id: run.job.id, since: at(-30) }))["mails"], []);
    refused(await call("use_reserve_address"), /No reserve address is set/);
    refused(await kit.h.call("fill_password", { agent: "other", job_id: run.job.id }), /held by agent browser, not other/);
  });

  test("fill_password clears the field before typing, and two calls at once never mix their keys", async (t) => {
    // Siemens, 2026-11-23: two agent sessions typed into one password field at once and
    // a retry typed after what was left, so the field held 48 characters and the site
    // kept a password the vault did not have.
    const run = await workdayJob(t);
    const browser = await agentBrowser(t, run.proxy);
    const args = { agent: "browser", job_id: run.job.id };
    await browser("browser_navigate", { url: `${site.url}${WORKDAY}/login` });

    const field = fake.focus("password");
    field.value = "half-typed";
    await kit.ok("fill_password", args);
    const password = (await vaultSites(run.vault))[new URL(site.url).host]?.password;
    assert.ok(password);
    assert.equal(field.value, password, "what was in the field is gone");

    const confirm = fake.focus("password", "Verify Password");
    const both = await Promise.all([kit.h.call("fill_password", args), kit.h.call("fill_password", args)]);
    for (const res of both) assert.equal(res.isError, false, res.text);
    assert.equal(confirm.value, password, "one password, not two interleaved");
  });

  test("a sign-in the site rejects: a never-confirmed account is forgotten and made again, a confirmed one gets a new password through the site's reset mail", async (t) => {
    // Siemens and Mercedes, 2026-11-23: the vault kept a password for a registration
    // that never finished, so every later sign-in failed and only the user could get in.
    const run = await workdayJob(t);
    const browser = await agentBrowser(t, run.proxy);
    const host = new URL(site.url).host;
    const ok = async (name: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> =>
      kit.ok(name, { agent: "browser", job_id: run.job.id, ...extra });
    await browser("browser_navigate", { url: `${site.url}${WORKDAY}/login` });

    // Registration typed, never confirmed; the sign-in is rejected: the vault forgets it.
    fake.focus("password");
    await ok("fill_password");
    const first = (await vaultSites(run.vault))[host]?.password;
    assert.equal((await ok("get_account"))["confirmed"], false);
    const forgotten = await ok("account_outcome", { outcome: "rejected" });
    assert.equal(forgotten["exists"], false);
    assert.match(String(forgotten["next"]), /register again/i);
    assert.equal((await vaultSites(run.vault))[host], undefined);

    // Registered again, and this time the site took it.
    fake.focus("password");
    assert.equal((await ok("fill_password"))["created"], true);
    const second = (await vaultSites(run.vault))[host]?.password;
    assert.ok(second && second !== first);
    assert.equal((await ok("account_outcome", { outcome: "signed-up" }))["confirmed"], true);
    assert.equal((await ok("get_account"))["confirmed"], true);

    // A confirmed account is never forgotten: a rejected sign-in goes to the reset.
    const reset = await ok("account_outcome", { outcome: "rejected" });
    assert.equal(reset["exists"], true);
    assert.match(String(reset["next"]), /new_password/);

    // The new-password field and its confirmation get one new password; sign-in then uses it.
    const fresh = fake.focus("password", "New Password");
    assert.equal((await ok("fill_password", { new_password: true }))["created"], true);
    const third = (await vaultSites(run.vault))[host]?.password;
    assert.ok(third && third !== second);
    assert.equal(fresh.value, third);
    const again = fake.focus("password", "Confirm New Password");
    assert.equal((await ok("fill_password", { new_password: true }))["created"], false);
    assert.equal(again.value, third);
    assert.equal((await ok("account_outcome", { outcome: "signed-in" }))["confirmed"], true);
    const signIn = fake.focus("password");
    await ok("fill_password");
    assert.equal(signIn.value, third);

    // A reset that is rejected too goes to the user.
    fake.focus("password", "New Password");
    await ok("fill_password", { new_password: true });
    const stuck = await ok("account_outcome", { outcome: "rejected" });
    assert.match(String(stuck["next"]), /flag the job with kind login/);
  });

  test("an account the user set by hand counts as confirmed", async (t) => {
    const run = await workdayJob(t);
    const browser = await agentBrowser(t, run.proxy);
    const r = spawnSync(process.execPath, [VAULT_CLI, "set", new URL(site.url).host], {
      input: "Hand-Made-2026#\n",
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "", AUTOPILOT_VAULT: run.vault, AUTOPILOT_VAULT_KEY: key, AUTOPILOT_PIPELINE: join(run.root, "pipeline.yml") },
    });
    assert.equal(r.status, 0, r.stderr);
    await browser("browser_navigate", { url: `${site.url}${WORKDAY}/login` });
    assert.equal((await kit.ok("get_account", { agent: "browser", job_id: run.job.id }))["confirmed"], true);
  });
});
