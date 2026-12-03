// Employer replies through the core's commands: which application a mail moves, that it never
// moves one backwards, that an unsure mail waits for the user, and that reading again changes
// nothing. The mailbox is a list in memory behind the same interface the real ones have.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { Mail, MailSource } from "../src/accounts/mail.ts";
import { openCore, type Who } from "../src/core/core.ts";
import { Settings } from "../src/settings/store.ts";

const ADDRESS = "jobs@autopilot.test";
const NOW = "2026-12-10T10:00:00.000Z";

class Inbox implements MailSource {
  mails: Mail[] = [];
  opened: string[] = [];
  add(id: string, from: string, receivedAt: string, subject: string, text = ""): void {
    this.mails.push({ id, from, receivedAt, subject, text });
  }
  async find(query: Parameters<MailSource["find"]>[0]): Promise<Mail[]> {
    const found = this.mails.filter((m) => query.to === ADDRESS && query.from(m.from) && !query.skip?.(m.id) && new Date(m.receivedAt) >= query.since);
    this.opened.push(...found.map((m) => m.id));
    return found;
  }
}

function core(t: TestContext) {
  const data = mkdtempSync(join(tmpdir(), "otium-replies-"));
  const settings = Settings.open(data);
  settings.set("pipeline.accounts.address", ADDRESS, "dashboard");
  settings.close();
  const inbox = new Inbox();
  let at = "2026-12-02T10:00:00.000Z";
  const opened = openCore(data, () => new Date(at), { stateDb: join(data, "none.db"), mail: { source: inbox, senders: {} }, env: {} });
  const halt = { stop: async () => {} };
  t.after(async () => {
    await halt.stop();
    opened.close();
    rmSync(data, { recursive: true, force: true });
  });
  const give = (command: string, input: Record<string, unknown> = {}, who: Who = "dashboard") => opened.give(command, input, who) as Promise<Record<string, any>>;
  const add = async (company: string, role: string) => (await give("add_application", { company, role }))["job"].id as string;
  const status = async (id: string) => (await give("list_ledger", { job_id: id }))["jobs"][0].status as string;
  /** Asks for a read at `when` and waits until the service has done it. */
  const read = async (when = NOW) => {
    at = when;
    await give("read_replies");
    halt.stop = opened.orchestrate(5);
    for (let i = 0; i < 400; i++) {
      const listed = await give("list_replies");
      if (listed["mail"].readAt === when) {
        await halt.stop();
        halt.stop = async () => {};
        return listed;
      }
      await sleep(5);
    }
    throw new Error("the mail was not read");
  };
  return { give, add, status, read, inbox };
}

test("a rejection and an invite move their applications, with the mail named in the event", async (t) => {
  const { give, add, status, read, inbox } = core(t);
  const rejected = await add("Mockwerk", "ML Intern");
  const invited = await add("Datafabrik", "Data Student");
  inbox.add("m1", "hr@mockwerk.example", "2026-12-04T09:00:00.000Z", "Your application", "Unfortunately, we will not be moving forward.");
  inbox.add("m2", "kim@datafabrik.example", "2026-12-05T09:00:00.000Z", "Interview invitation", "We would like to invite you to an interview.");
  inbox.add("m3", "news@shop.example", "2026-12-05T10:00:00.000Z", "Sale", "Unfortunately the sale ends today.");
  const listed = await read();
  assert.deepEqual([await status(rejected), await status(invited)], ["Rejected", "Interviewing"]);
  assert.deepEqual(listed["replies"].map((r: any) => [r.id, r.job, r.outcome]), [["m2", invited, "applied"], ["m1", rejected, "applied"]]);
  assert.deepEqual(inbox.opened.sort(), ["m1", "m2"]);
  const events = (await give("list_ledger", { job_id: rejected }))["events"];
  assert.deepEqual([events.at(-1).kind, events.at(-1).reason, events.at(-1).who], ["job_status_changed", "mail m1", "pipeline"]);
  assert.equal(JSON.stringify(listed).includes("moving forward"), false);
});

test("a mail about a portal account is no reply to an application, whatever its sender's name holds", async (t) => {
  const { add, status, read, inbox } = core(t);
  const job = await add("Mockwerk", "ML Intern");
  inbox.add("m1", "no-reply@mockwerke.example", "2026-12-04T09:00:00.000Z", "Mockwerke Careers: verify your email address", "Enter this verification code: 123456");
  inbox.add("m2", "no-reply@mockwerk.example", "2026-12-05T09:00:00.000Z", "Passwort zurücksetzen", "Öffnen Sie diesen Link.");
  const listed = await read();
  assert.equal(await status(job), "Applied");
  assert.deepEqual(listed["replies"].map((r: any) => [r.id, r.job, r.outcome]), [["m2", null, "noted"], ["m1", null, "noted"]]);
});

test("a mail never moves an application backwards, and reading again changes nothing", async (t) => {
  const { give, add, status, read, inbox } = core(t);
  const job = await add("Mockwerk", "ML Intern");
  inbox.add("m1", "kim@mockwerk.example", "2026-12-05T09:00:00.000Z", "Interview invitation", "We would like to invite you to an interview.");
  await read();
  inbox.add("m2", "hr@mockwerk.example", "2026-12-06T09:00:00.000Z", "Hello", "Here is how to find us.");
  inbox.add("m0", "hr@mockwerk.example", "2026-12-03T09:00:00.000Z", "Your application", "Unfortunately, we will not be moving forward.");
  const listed = await read("2026-12-10T11:00:00.000Z");
  assert.equal(await status(job), "Interviewing");
  assert.deepEqual(listed["replies"].map((r: any) => [r.id, r.outcome]), [["m2", "noted"], ["m1", "applied"], ["m0", "noted"]]);
  const before = (await give("list_ledger", { job_id: job }))["events"].length;
  await read("2026-12-10T12:00:00.000Z");
  assert.equal((await give("list_ledger", { job_id: job }))["events"].length, before);
  // Each mail was opened once.
  assert.deepEqual(inbox.opened.sort(), ["m0", "m1", "m2"]);
});

test("a mail that fits two applications changes nothing until the user places it", async (t) => {
  const { give, add, status, read, inbox } = core(t);
  const first = await add("Mockwerk", "ML Intern");
  const second = await add("Mockwerk", "Data Student");
  inbox.add("m1", "hr@mockwerk.example", "2026-12-04T09:00:00.000Z", "Your application", "Unfortunately, we will not be moving forward.");
  const listed = await read();
  assert.deepEqual([await status(first), await status(second)], ["Applied", "Applied"]);
  const [reply] = listed["replies"];
  assert.deepEqual([reply.job, reply.outcome, reply.candidates.map((c: any) => c.id).sort()], [null, "to_confirm", [first, second]]);
  await assert.rejects(give("settle_reply", { reply_id: "m1", job_id: second }, "agent:test"), /not yours to give/);
  await give("settle_reply", { reply_id: "m1", job_id: second });
  assert.deepEqual([await status(first), await status(second)], ["Applied", "Rejected"]);
  await assert.rejects(give("settle_reply", { reply_id: "m1" }), /waits for nothing/);
});
