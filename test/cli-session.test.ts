// The session plain `otium` opens: what its screen shows of a run, what its words and keys do
// to a job, and what it says when the run moves while the user watches.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { createSession } from "../src/cli/session.ts";
import { tailoringCore } from "./core-tasks-kit.ts";

async function open(t: TestContext) {
  const kit = await tailoringCore(t);
  const started: string[][] = [];
  const opened: string[] = [];
  const session = createSession({
    version: "9.9.9",
    core: kit.core,
    services: () => ({ running: ["pipeline", "review"], awake: false }),
    launch: async (args) => (started.push(args), 0),
    openUrl: async (url) => void opened.push(url),
    color: false,
  });
  /** A job handed to the user, as an agent that met a CAPTCHA leaves it. */
  const flag = async (): Promise<string> => {
    const task = (await kit.give("next_task"))["task"];
    await kit.give("report_task", { task_id: task.id, outcome: "needs_you", reason: "a CAPTCHA" });
    return task.jobId;
  };
  const job = async (id: string) => (await kit.give("get_job", { job_id: id }))["progress"];
  return { kit, session, started, opened, flag, job };
}

test("the screen shows the services, the run, how far its jobs are, who works and what needs you", async (t) => {
  const { kit, session, flag } = await open(t);
  const id = await flag();
  await kit.give("next_task");
  const screen = await session.screen();
  assert.match(screen, /Otium v9\.9\.9/);
  assert.match(screen, /running: pipeline, review/);
  assert.match(screen, /run-1 running/);
  assert.match(screen, /8 sourced .* 2 selected/);
  assert.match(screen, /a is working on job-\d+ .+towards tailored/);
  assert.match(screen, /Needs you \(1\)\n\s+1 {2}Scored GmbH.+\n\s+a CAPTCHA/);
  assert.ok(screen.includes(id));
});

test("a key and a number act on the job the screen listed there", async (t) => {
  const { session, flag, job, opened } = await open(t);
  const id = await flag();
  await session.screen();
  await session.line("o 1");
  assert.equal(opened.length, 1);
  assert.match((await session.line("h 1 solved it")).text, /handed back/i);
  assert.notEqual((await job(id)).state, "needs_you");
});

test("skip works by job id too, and a refusal or a number not listed is said, not thrown", async (t) => {
  const { session, flag, job } = await open(t);
  const id = await flag();
  await session.screen();
  assert.match((await session.line("a 1")).text, /approv/i, "a job that asks for no approval refuses it");
  assert.match((await session.line("s 7")).text, /no job 7/i);
  await session.line(`/skip ${id} not for me`);
  assert.equal((await job(id)).state, "skipped");
});

test("slash commands start and stop through the launcher, reach every core command and leave", async (t) => {
  const { session, started } = await open(t);
  await session.line("/run dry");
  await session.line("/start");
  assert.deepEqual(started, [["run", "dry"], ["start"]]);
  assert.match((await session.line("/get_status")).text, /run-1/);
  assert.match((await session.line("/stop")).text, /stopped/);
  assert.match((await session.line("/help")).text, /\/run dry\|live/);
  assert.match((await session.line("/stauts")).text, /\/status/);
  assert.equal((await session.line("/quit")).quit, true);
});

test("Tab completes slash commands", async (t) => {
  const { session } = await open(t);
  assert.deepEqual(session.complete("/ap")[0], ["/approve", "/approve_job", "/approve_provisional"]);
  assert.deepEqual(session.complete("hello")[0], []);
});

test("a change in the run is told once, and nothing while it stands still", async (t) => {
  const { session, flag } = await open(t);
  await session.screen();
  assert.equal(await session.news(), null);
  await flag();
  assert.match((await session.news()) ?? "", /1 job needs you/);
  assert.equal(await session.news(), null);
});
