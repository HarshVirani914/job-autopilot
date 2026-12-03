// Accounts on company portals in the new core: the applying agent makes the account with the
// dedicated address, has the vaulted password typed and reads the verification link, only on
// the site of the job it holds. The browser and the mailbox are fakes.

import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";

import { generateX25519Identity } from "age-encryption";

import type { MailQuery } from "../src/accounts/mail.ts";
import { Vault } from "../src/accounts/vault.ts";
import type { PageBrowser } from "../src/applying/page.ts";
import { FAKE_CV, readyToStage, setSetting, tailorNext } from "./core-apply-kit.ts";
import { tailoringCore } from "./core-tasks-kit.ts";
import { NOW } from "./discovery-kit.ts";

/** A browser with one page open and one focused field, which key presses type into. */
function formBrowser() {
  const page = { url: "about:blank", field: "" };
  const browser: PageBrowser = {
    async callTool(name, args) {
      if (name === "browser_press_key") {
        const key = String(args["key"]);
        if (key === "Backspace") page.field = "";
        else if (key !== "ControlOrMeta+A") page.field += key;
        return { isError: false, text: "", images: [] };
      }
      const info = { url: page.url, tag: "INPUT", type: "password", length: page.field.length };
      return { isError: false, text: `AUTOPILOT_PROBE_${Buffer.from(JSON.stringify(info)).toString("base64")}`, images: [] };
    },
    scrub: async (text) => text,
  };
  return { page, browser };
}

async function portal(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "otium-vault-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const vault = new Vault(join(dir, "vault.age"), await generateX25519Identity(), () => new Date(NOW));
  const asked: MailQuery[] = [];
  const inbox: { receivedAt: string; text: string }[] = [];
  const form = formBrowser();
  const kit = await tailoringCore(t, {
    batch: 1,
    env: { AUTOPILOT_CV_SCRIPT: FAKE_CV },
    browser: form.browser,
    vault,
    mail: { source: { find: async (q) => (asked.push(q), inbox.map((m) => ({ ...m, id: "m1", from: "no-reply@greenhouse.io", to: q.to, subject: "Verify" }))) }, senders: {} },
  });
  await readyToStage(kit.data);
  setSetting(kit.data, "pipeline.approval.new_system", false);
  setSetting(kit.data, "pipeline.accounts.address", "jordan+jobs@example.com");
  const jobId = await tailorNext(kit.give);
  await kit.settle(jobId, "staged");
  const task = (await kit.give("next_task"))["task"];
  form.page.url = task.applyUrl;
  const on = (command: string, input: Record<string, unknown> = {}) => kit.give(command, { task_id: task.id, ...input });
  return { ...kit, task, on, page: form.page, vault, asked, inbox };
}

test("the agent registers with the dedicated address, and the password is typed but never returned", async (t) => {
  const kit = await portal(t);
  const before = await kit.on("get_account");
  assert.deepEqual([before["email"], before["exists"]], ["jordan+jobs@example.com", false]);
  const filled = await kit.on("fill_password");
  assert.deepEqual([filled["email"], filled["created"]], ["jordan+jobs@example.com", true]);
  assert.equal(kit.page.field, await kit.vault.password(filled["site"]));
  assert.ok(!JSON.stringify(filled).includes(kit.page.field));
  const confirmed = await kit.on("account_outcome", { outcome: "signed-up" });
  assert.deepEqual([confirmed["confirmed"], confirmed["next"]], [true, "Go on with the application."]);
});

test("verification mail gives only the links to the job's site and the codes", async (t) => {
  const kit = await portal(t);
  await kit.on("fill_password");
  const link = new URL("/verify?t=1", kit.task.applyUrl).href;
  kit.inbox.push({ receivedAt: NOW, text: `Your code: 482913\nOpen ${link} or https://elsewhere.test/x` });
  const found = await kit.on("get_verification", { since: NOW });
  assert.deepEqual(found["mails"], [{ receivedAt: NOW, links: [link], codes: ["482913"] }]);
  assert.equal(kit.asked[0]?.to, "jordan+jobs@example.com");
});

test("accounts are refused on any other site, and for a task another agent holds", async (t) => {
  const kit = await portal(t);
  kit.page.url = "https://elsewhere.test/login";
  await assert.rejects(kit.on("fill_password"), { name: "Refusal", message: /not on job .*'s site; accounts are used only there/ });
  assert.equal(kit.page.field, "");
  await assert.rejects(kit.give("get_account", { task_id: kit.task.id }, "agent:b"), { name: "Refusal" });
});

test("a refused reserve address sends the job to the user in the core's words", async (t) => {
  const kit = await portal(t);
  await assert.rejects(kit.on("use_reserve_address"), { name: "Refusal", message: /report the task needs_you/ });
});
