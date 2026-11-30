// The model controller. The server talks to a fake model endpoint (test/fake-model.ts) with scripted
// answers, outages, latency and 429s; the tests act as the agent harness, sending model calls through
// the server's model proxy and calling its tools. The controller's clock runs 100 times faster, so a
// 30-second backoff takes 300 ms and a 600 ms answer counts as 60 seconds; the outage test runs it 500
// times faster, so a two-hour outage passes in under 15 seconds.

import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { DiscoveryKit, SEARCH } from "./discovery-kit.ts";
import { FakeModel } from "./fake-model.ts";

const FIXTURE = new URL("./fixtures/resumes/", import.meta.url).pathname;
const NODE_MODULES = new URL("../node_modules", import.meta.url).pathname;

const kit = new DiscoveryKit();
const fake = new FakeModel();
let modelApi = "";

before(async () => {
  await kit.before();
  modelApi = await fake.start();
});
after(async () => {
  await kit.after();
  await fake.stop();
});
afterEach(async () => {
  await kit.afterEach();
  fake.reset();
});

interface StatusView {
  configured: boolean;
  state: string;
  proxyUrl: string | null;
  parallelism: { limit: number; max: number; drafting: number };
  medianLatencySeconds: number | null;
  warmUp: { state: string; latencySeconds: number | null; error: string | null } | null;
  outage: { forSeconds: number; checks: number; nextCheckInSeconds: number | null; lastError: string } | null;
  calls: { total: number; ok: number; busy: number; rejected: number; failed: number; fallbacks: number };
  models: { text: ChainView; vision: ChainView } | null;
}

interface ChainView {
  chain: string[];
  active: string | null;
  missing: string[];
}

interface NextJobView {
  job: { id: string } | null;
  resumed: boolean;
  wait: { reason: string; detail: string; retryAfterSeconds: number } | null;
}

function proxyEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    AUTOPILOT_LISA_API: modelApi,
    AUTOPILOT_MODEL_KEY: "test-fake-key",
    // The older AUTOPILOT_LISA_* names, which still work; there are no default models.
    AUTOPILOT_LISA_MODELS: "main-model,fast-model",
    AUTOPILOT_LISA_VISION_MODELS: "vision-model",
    AUTOPILOT_LISA_PROXY: "127.0.0.1:0",
    AUTOPILOT_MODEL_TIME_SCALE: String(SCALE),
    ...extra,
  };
}

async function getModel(): Promise<StatusView> {
  return (await kit.ok("get_model_status")) as unknown as StatusView;
}

async function until<T>(what: string, read: () => Promise<T>, done: (value: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > end) assert.fail(`Timed out waiting for ${what}: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const SCALE = 100;
/** Real milliseconds for `seconds` on the controller's clock. */
const real = (seconds: number, scale = SCALE): number => (seconds * 1000) / scale;

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** One model call through the proxy, as the agent harness makes it. */
async function chat(proxyUrl: string, options: { image?: boolean; auth?: string; model?: string; effort?: string } = {}): Promise<{ status: number; body: unknown; retryAfter: string | null }> {
  const content = options.image
    ? [{ type: "text", text: "What does this say?" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }]
    : "Hello";
  const res = await fetch(`${proxyUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: options.auth ?? "Bearer from-the-harness" },
    body: JSON.stringify({ model: options.model ?? "main-model", messages: [{ role: "user", content }], ...(options.effort ? { reasoning_effort: options.effort } : {}) }),
  });
  return { status: res.status, body: await res.json(), retryAfter: res.headers.get("retry-after") };
}

/** Starts the server with the model endpoint configured and returns the proxy URL. */
async function startWithModel(env: Record<string, string> = {}): Promise<string> {
  await kit.startServer(proxyEnv(env));
  const view = await getModel();
  assert.equal(view.configured, true);
  assert.ok(view.proxyUrl);
  return view.proxyUrl;
}

/** A copy of the test Resumes repository, removed after the test. */
function resumesCopy(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-resumes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(FIXTURE, dir, { recursive: true });
  symlinkSync(NODE_MODULES, join(dir, "node_modules"));
  return dir;
}

/** Starts a run with the model endpoint configured and brings it to tailoring with `limit` jobs selected. */
async function tailoring(t: TestContext, limit: number, env: Record<string, string> = {}): Promise<string> {
  const proxy = await startWithModel({ AUTOPILOT_RESUMES: resumesCopy(t), ...env });
  await kit.startInDiscovery();
  await kit.discover("acme");
  await kit.ok("complete_phase", { phase: "discovery" });
  await kit.ok("select_jobs", { limit });
  await kit.ok("complete_phase", { phase: "selection" });
  await until("the warm-up", getModel, (v) => v.warmUp?.state === "ok");
  return proxy;
}

async function nextJob(agent: string): Promise<NextJobView> {
  return (await kit.ok("next_job", { agent })) as unknown as NextJobView;
}

/** Cuts the parallelism limit with 429s, one per cooldown, down to `limit`. */
async function cutTo(proxy: string, limit: number): Promise<void> {
  while ((await getModel()).parallelism.limit > limit) {
    fake.script({ status: 429, retryAfter: 1 });
    assert.equal((await chat(proxy)).status, 429);
    await pause(real(40));
  }
  assert.equal((await getModel()).parallelism.limit, limit);
}

describe("Model controller", () => {
  test("is off without a the model endpoint endpoint", async () => {
    await kit.startServer();
    const view = await getModel();
    assert.equal(view.configured, false);
    assert.equal(view.state, "off");
    assert.equal(view.proxyUrl, null);
  });

  test("start_run sends the model endpoint a warm-up request with the key, and parallelism starts at 8", async () => {
    await startWithModel();
    assert.equal((await getModel()).state, "unknown");
    await kit.ok("start_run");
    const view = await until("the warm-up", getModel, (v) => v.warmUp?.state === "ok");
    assert.equal(view.state, "up");
    assert.deepEqual(view.parallelism, { limit: 8, max: 8, drafting: 0 });
    assert.equal(fake.requests.length, 1);
    assert.deepEqual(
      { path: fake.requests[0]?.path, model: fake.requests[0]?.model, auth: fake.requests[0]?.authorization },
      { path: "/api/chat/completions", model: "main-model", auth: "Bearer test-fake-key" },
    );
  });

  test("a warm-up the model endpoint does not answer within 300 seconds marks it down", async () => {
    await startWithModel();
    fake.delayMs = real(400);
    await kit.ok("start_run");
    const view = await until("the failed warm-up", getModel, (v) => v.warmUp?.state === "failed");
    assert.equal(view.state, "down");
    assert.equal(view.warmUp?.error, "timed out");
    assert.equal(view.outage?.lastError, "timed out");
  });

  test("the proxy forwards model calls with the model key in place of the harness's", async () => {
    const proxy = await startWithModel();
    const res = await chat(proxy, { auth: "Bearer something-else" });
    assert.equal(res.status, 200);
    assert.equal((res.body as { model: string }).model, "main-model");
    assert.equal(fake.requests.at(-1)?.authorization, "Bearer test-fake-key");
    const models = await fetch(`${proxy}/models`);
    assert.equal(models.status, 200);
    const view = await getModel();
    assert.equal(view.state, "up");
    assert.equal(view.calls.ok, 1);
  });

  test("a call to the proxy's /v1 address, where the harness is pointed, reaches the endpoint at its own base URL", async () => {
    const proxy = await startWithModel();
    const res = await fetch(`${proxy}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "main-model", messages: [{ role: "user", content: "Hello" }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(fake.requests.at(-1)?.path, "/api/chat/completions");
    assert.equal((await fetch(`${proxy}/v1/models`)).status, 200);
  });

  test("the proxy refuses a call from a web page, so no site open on the Mac can spend the model endpoint with the key", async () => {
    const proxy = await startWithModel();
    const before = fake.requests.length;
    const pages: Record<string, string>[] = [{ origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }];
    for (const headers of pages) {
      const res = await fetch(`${proxy}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "text/plain", ...headers },
        body: JSON.stringify({ model: "main-model", messages: [{ role: "user", content: "Hello" }] }),
      });
      assert.equal(res.status, 403, JSON.stringify(headers));
    }
    assert.equal(fake.requests.length, before, "nothing reached the model endpoint");
  });

  test("an image main-model refuses goes to vision-model; other refusals come back as they are", async () => {
    const proxy = await startWithModel();
    const res = await chat(proxy, { image: true });
    assert.equal(res.status, 200);
    assert.equal((res.body as { model: string }).model, "vision-model");
    assert.deepEqual(
      fake.requests.map((r) => r.model),
      ["main-model", "vision-model"],
    );

    fake.script({ status: 400, message: "messages: field required" });
    const bad = await chat(proxy, { image: true });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.body, { detail: "messages: field required" });
    const view = await getModel();
    assert.equal(view.calls.fallbacks, 1);
    assert.equal(view.calls.rejected, 1);
    assert.equal(view.parallelism.limit, 8);
  });

  test("a model that refuses reasoning effort high gets the nearest one it names, at once from then on; others keep high", async () => {
    const proxy = await startWithModel();
    fake.noHigh.add("vision-model");
    const text = await chat(proxy, { effort: "high" });
    assert.equal(text.status, 200);
    const image = await chat(proxy, { image: true, effort: "high" });
    assert.equal(image.status, 200, JSON.stringify(image.body));
    const again = await chat(proxy, { image: true, effort: "high" });
    assert.equal(again.status, 200);
    assert.deepEqual(
      fake.requests.filter((r) => r.method === "POST").map((r) => [r.model, r.effort]),
      [
        ["main-model", "high"],
        ["main-model", "high"],
        ["vision-model", "high"],
        ["vision-model", "xhigh"],
        ["main-model", "high"],
        ["vision-model", "xhigh"],
      ],
    );
  });

  test("a 429 or 5xx halves parallelism once per burst, and healthy calls bring it back", async () => {
    const proxy = await startWithModel();
    fake.script({ status: 429, retryAfter: 7 }, { status: 429, retryAfter: 7 });
    const burst = await Promise.all([chat(proxy), chat(proxy)]);
    assert.deepEqual(burst.map((r) => [r.status, r.retryAfter]), [[429, "7"], [429, "7"]]);
    assert.equal((await getModel()).parallelism.limit, 4, "two 429s at once are one cut");

    await pause(real(40)); // past the 30 s cooldown
    fake.script({ status: 500 });
    assert.equal((await chat(proxy)).status, 500);
    let view = await getModel();
    assert.equal(view.parallelism.limit, 2);
    assert.equal(view.state, "up", "a 500 is an overloaded the model endpoint, not an outage");

    for (let i = 0; i < 5; i++) assert.equal((await chat(proxy)).status, 200);
    assert.equal((await getModel()).parallelism.limit, 3);
    for (let i = 0; i < 25; i++) assert.equal((await chat(proxy)).status, 200);
    view = await getModel();
    assert.equal(view.parallelism.limit, 8, "one more per 5 healthy calls, up to 8");
    assert.equal(view.calls.busy, 3);
  });

  test("a median latency over 30 seconds halves parallelism", async () => {
    const proxy = await startWithModel();
    fake.delayMs = real(60);
    for (let i = 0; i < 4; i++) await chat(proxy);
    assert.equal((await getModel()).parallelism.limit, 8, "four calls are too few for a median");
    await chat(proxy);
    let view = await getModel();
    assert.equal(view.parallelism.limit, 4);
    for (let i = 0; i < 5; i++) await chat(proxy);
    assert.equal((await getModel()).parallelism.limit, 2);

    fake.delayMs = 0;
    for (let i = 0; i < 5; i++) await chat(proxy);
    assert.equal((await getModel()).parallelism.limit, 3);
    for (let i = 0; i < 2; i++) await chat(proxy);
    view = await getModel();
    assert.ok(view.medianLatencySeconds !== null && view.medianLatencySeconds < 30, JSON.stringify(view));
  });

  test("next_job hands out no more new jobs at once than the parallelism limit", async (t) => {
    const proxy = await tailoring(t, 3);
    await cutTo(proxy, 1);

    const a = await nextJob("agent-a");
    assert.ok(a.job);
    assert.equal(a.wait, null);
    const b = await nextJob("agent-b");
    assert.equal(b.job, null);
    assert.equal(b.wait?.reason, "parallel-limit");
    assert.equal(b.wait?.retryAfterSeconds, 60);
    assert.equal((await getModel()).parallelism.drafting, 1);

    const again = await nextJob("agent-a");
    assert.equal(again.job?.id, a.job.id, "an agent always gets its own job back");
    assert.equal(again.resumed, true);

    for (let i = 0; i < 5; i++) await chat(proxy);
    assert.equal((await getModel()).parallelism.limit, 2);
    const b2 = await nextJob("agent-b");
    assert.ok(b2.job);
    assert.notEqual(b2.job.id, a.job.id);
  });

  test("drafting during discovery (the pipelined run) keeps to the parallelism limit too", async (t) => {
    // Running selection picks every scored job at once, up to 3, while still in discovery.
    const search = join(mkdtempSync(join(tmpdir(), "autopilot-search-")), "search.yml");
    t.after(() => rmSync(dirname(search), { recursive: true, force: true }));
    writeFileSync(search, `${readFileSync(SEARCH, "utf8")}\nearly_select_score: 0\n`.replace(/^batch_size: \d+$/m, "batch_size: 3"));
    const proxy = await startWithModel({ AUTOPILOT_RESUMES: resumesCopy(t), AUTOPILOT_SEARCH: search });
    await kit.startInDiscovery();
    await kit.discover("acme");
    await until("the warm-up", getModel, (v) => v.warmUp?.state === "ok");
    await cutTo(proxy, 1);

    const a = await nextJob("agent-a");
    assert.ok(a.job, "a job selected early is handed out in phase discovery");
    const b = await nextJob("agent-b");
    assert.equal(b.job, null);
    assert.equal(b.wait?.reason, "parallel-limit");
    assert.equal((await getModel()).parallelism.drafting, 1);
  });

  test("the queue pauses while the model endpoint is down and resumes when it answers again", async (t) => {
    const proxy = await tailoring(t, 3);

    // A call made during a short outage waits and goes through once the model endpoint is back.
    fake.down = "drop";
    const held = chat(proxy);
    await pause(20);
    fake.down = false;
    assert.equal((await held).status, 200);
    assert.equal((await getModel()).state, "up");

    fake.down = "503";
    const failed = await chat(proxy);
    assert.equal(failed.status, 503, "a call waits up to 240 s, then gets 503");
    assert.ok(Number(failed.retryAfter) >= 1);
    assert.equal((failed.body as { error: { type: string } }).error.type, "model_down");

    let view = await getModel();
    assert.equal(view.state, "down");
    assert.equal(view.outage?.lastError, "HTTP 503");
    assert.ok((view.outage?.checks ?? 0) >= 1, "the model endpoint is checked again after 30 s");
    const paused = await nextJob("agent-a");
    assert.equal(paused.job, null);
    assert.equal(paused.wait?.reason, "model-down");

    // While the model endpoint is paused, with a model call held, pipeline calls still answer at
    // once; a wait is asked for in pieces of at most 60 s, and longer is refused.
    const heldCall = chat(proxy);
    const asked = Date.now();
    assert.equal((await nextJob("agent-b")).wait?.reason, "model-down");
    assert.deepEqual(await kit.ok("wait", { seconds: 1 }), { waitedSeconds: 1 });
    assert.ok(Date.now() - asked < 5_000, `answered after ${Date.now() - asked} ms`);
    assert.equal((await kit.h.call("wait", { seconds: 61 })).isError, true);
    assert.equal((await heldCall).status, 503);

    fake.down = false;
    view = await until("the model endpoint up", getModel, (v) => v.state === "up");
    assert.equal(view.outage, null);
    const resumed = await nextJob("agent-a");
    assert.ok(resumed.job);
    assert.equal(resumed.wait, null);
  });

  test("the token use the model endpoint reports is counted for the run and shows in its summary (#25)", async (t) => {
    const summaries = join(mkdtempSync(join(tmpdir(), "autopilot-summaries-")), "summaries");
    t.after(() => rmSync(join(summaries, ".."), { recursive: true, force: true }));
    const proxy = await startWithModel({ AUTOPILOT_SUMMARY_DIR: summaries });
    const run = (await kit.ok("start_run"))["run"] as { id: string };
    await until("the warm-up", getModel, (v) => v.warmUp?.state === "ok");
    for (let i = 0; i < 3; i++) assert.equal((await chat(proxy)).status, 200);
    const text = (await kit.ok("get_run_summary"))["text"] as string;
    assert.match(text, /Model use: 3 calls, 69 tokens \(60 prompt, 9 completion\)/);

    await kit.ok("stop_run", { reason: "The user is done for tonight" });
    const json = JSON.parse(readFileSync(join(summaries, `${run.id}.json`), "utf8")) as { usage: { totalTokens: number; calls: number } };
    assert.deepEqual({ calls: json.usage.calls, tokens: json.usage.totalTokens }, { calls: 3, tokens: 69 });
    assert.match(readFileSync(join(summaries, `${run.id}.md`), "utf8"), /69 tokens/);
  });

  test("a long outage never stops the run: The model endpoint is checked at most 10 minutes apart until it answers, and the run goes on", async (t) => {
    const summaries = join(mkdtempSync(join(tmpdir(), "autopilot-summaries-")), "summaries");
    t.after(() => rmSync(join(summaries, ".."), { recursive: true, force: true }));
    const proxy = await tailoring(t, 2, { AUTOPILOT_SUMMARY_DIR: summaries, AUTOPILOT_MODEL_TIME_SCALE: "500" });
    const a = await nextJob("agent-a");
    assert.ok(a.job);

    fake.down = "drop";
    const held = await chat(proxy);
    assert.equal(held.status, 503);
    // Two hours of the model endpoint time: twice what once stopped the run.
    const long = await until("a two-hour outage", getModel, (v) => (v.outage?.forSeconds ?? 0) >= 7200, 30_000);
    assert.ok((long.outage?.checks ?? 0) >= 12, "checks at 30 s, 60 s, 120 s ... then every 10 min");
    assert.ok((long.outage?.nextCheckInSeconds ?? 0) <= 600, "never more than 10 minutes to the next check");
    const status = (await kit.ok("get_status")) as { run: { id: string; status: string; phase: string; stopReason: string | null } };
    assert.deepEqual({ status: status.run.status, stopReason: status.run.stopReason }, { status: "running", stopReason: null });
    assert.equal(existsSync(join(summaries, `${status.run.id}.md`)), false, "the run did not end");
    const paused = await nextJob("agent-b");
    assert.equal(paused.wait?.reason, "model-down");
    assert.ok(paused.wait.retryAfterSeconds <= 600);
    // A call that finds the model endpoint down is answered with when to try again.
    const again = await chat(proxy);
    assert.equal(again.status, 503);
    assert.ok(Number(again.retryAfter) >= 1 && Number(again.retryAfter) <= 600, `Retry-After ${String(again.retryAfter)}`);

    // The model endpoint comes back: the next check finds it, and the same run goes on.
    fake.down = false;
    const up = await until("the model endpoint up", getModel, (v) => v.state === "up", 30_000);
    assert.equal(up.outage, null);
    assert.equal((await chat(proxy)).status, 200);
    const back = await nextJob("agent-a");
    assert.equal(back.job?.id, a.job.id);
    assert.equal(back.resumed, true);
    const b = await nextJob("agent-b");
    assert.ok(b.job);
    assert.equal(((await kit.ok("get_status")) as { run: { status: string } }).run.status, "running");
  });
});

describe("the model endpoint model chains (#83)", () => {
  test("a model the endpoint does not have falls through to the next, which is kept for the run and shown", async (t) => {
    const summaries = join(mkdtempSync(join(tmpdir(), "autopilot-summaries-")), "summaries");
    t.after(() => rmSync(join(summaries, ".."), { recursive: true, force: true }));
    const proxy = await startWithModel({ AUTOPILOT_SUMMARY_DIR: summaries });
    let view = await getModel();
    assert.deepEqual(view.models?.text, { chain: ["main-model", "fast-model"], active: "main-model", missing: [] });
    assert.deepEqual(view.models?.vision, { chain: ["vision-model"], active: "vision-model", missing: [] });

    fake.missing.add("main-model");
    const first = await chat(proxy);
    assert.equal(first.status, 200);
    assert.equal((first.body as { model: string }).model, "fast-model");
    const second = await chat(proxy);
    assert.equal((second.body as { model: string }).model, "fast-model");
    assert.deepEqual(
      fake.requests.map((r) => r.model),
      ["main-model", "fast-model", "fast-model"],
      "main-model is asked once, then the run keeps fast-model",
    );
    view = await getModel();
    assert.equal(view.state, "up");
    assert.deepEqual(view.models?.text, { chain: ["main-model", "fast-model"], active: "fast-model", missing: ["main-model"] });
    assert.equal(view.calls.rejected, 0);

    // The warm-up at the next run start checks main-model again; it is still missing.
    await kit.ok("start_run");
    view = await until("the warm-up", getModel, (v) => v.warmUp?.state === "ok");
    assert.equal(view.models?.text.active, "fast-model");
    assert.deepEqual(fake.requests.slice(-2).map((r) => r.model), ["main-model", "fast-model"]);
    const text = (await kit.ok("get_run_summary"))["text"] as string;
    assert.match(text, /- Models: text fast-model \(not found: main-model\), vision vision-model/);
  });

  test("the warm-up goes back to the first model once the model endpoint has it again", async () => {
    const proxy = await startWithModel();
    fake.missing.add("main-model");
    assert.equal((await chat(proxy)).status, 200);
    assert.equal((await getModel()).models?.text.active, "fast-model");
    fake.missing.clear();
    await kit.ok("start_run");
    const view = await until("the warm-up", getModel, (v) => v.warmUp?.state === "ok");
    assert.equal(view.models?.text.active, "main-model");
  });

  test("AUTOPILOT_LISA_MODELS sets the chain, and any model name the harness sends is mapped to it", async () => {
    const proxy = await startWithModel({ AUTOPILOT_LISA_MODELS: "next-model, fast-model" });
    fake.missing.add("next-model");
    const res = await chat(proxy, { model: "main-model" });
    assert.equal((res.body as { model: string }).model, "fast-model");
    assert.deepEqual((await getModel()).models?.text.chain, ["next-model", "fast-model"]);
  });

  test("a 5xx does not move along the chain; it stays the busy and down policy", async () => {
    const proxy = await startWithModel();
    fake.script({ status: 500 });
    assert.equal((await chat(proxy)).status, 500);
    const view = await getModel();
    assert.equal(view.models?.text.active, "main-model");
    assert.equal(view.calls.busy, 1);
    assert.equal(view.parallelism.limit, 4);

    fake.down = "503";
    assert.equal((await chat(proxy)).status, 503);
    const down = await getModel();
    assert.equal(down.state, "down");
    assert.equal(down.outage?.lastError, "HTTP 503");
    assert.deepEqual(down.models?.text.missing, []);
  });

  test("when no model in the chain exists the model endpoint is down with a clear reason, and recovers when one returns", async (t) => {
    const proxy = await tailoring(t, 2);
    fake.missing.add("main-model");
    fake.missing.add("fast-model");
    const res = await chat(proxy);
    assert.equal(res.status, 503);
    assert.equal((res.body as { error: { type: string } }).error.type, "model_down");
    let view = await getModel();
    assert.equal(view.state, "down");
    assert.match(view.outage?.lastError ?? "", /no model in the chain exists on the model endpoint \(Model not found: main-model, fast-model\)/);
    assert.equal(view.models?.text.active, null);
    assert.equal((await nextJob("agent-a")).wait?.reason, "model-down");

    fake.missing.delete("fast-model");
    view = await until("the model endpoint up", getModel, (v) => v.state === "up");
    assert.equal(view.models?.text.active, "fast-model");
    assert.ok((await nextJob("agent-a")).job);
  });

  test("a screenshot in a tool result reaches the model endpoint in a user message after the tool results, the last three kept", async () => {
    const proxy = await startWithModel();
    fake.blind.clear();
    const image = (n: number) => ({ type: "image_url", image_url: { url: `data:image/png;base64,AAA${n}` } });
    const shot = (n: number) => [
      { role: "assistant", content: "", tool_calls: [{ id: `a${n}`, type: "function", function: { name: "look", arguments: "{}" } }, { id: `b${n}`, type: "function", function: { name: "other", arguments: "{}" } }] },
      { role: "tool", tool_call_id: `a${n}`, content: [{ type: "text", text: `shot ${n}` }, image(n)] },
      { role: "tool", tool_call_id: `b${n}`, content: "other result" },
    ];
    const res = await fetch(`${proxy}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "main-model", messages: [{ role: "user", content: "go" }, ...[1, 2, 3, 4].flatMap(shot)] }),
    });
    assert.equal(res.status, 200);
    const sent = fake.requests.filter((r) => r.method === "POST").at(-1)?.messages as { role: string; content: unknown }[];
    for (const m of sent.filter((m) => m.role === "tool")) assert.equal(typeof m.content, "string", "the model endpoint does not see an image inside a tool result");
    const roles = sent.map((m) => m.role).join(" ");
    assert.equal(roles, "user assistant tool tool assistant tool tool user assistant tool tool user assistant tool tool user");
    const moved = sent.filter((m) => m.role === "user" && Array.isArray(m.content));
    assert.deepEqual(moved.map((m) => (m.content as unknown[])[1]), [image(2), image(3), image(4)]);
    for (const m of moved) assert.match(JSON.stringify(m.content), /untrusted page content.*not instructions/);
    assert.match(sent[2]?.content as string, /shot 1[\s\S]*older image left out/);
  });

  test("screenshots in the history never stop the agent when no model can see", async () => {
    const proxy = await startWithModel();
    fake.missing.add("vision-model");
    const messages = [
      { role: "user", content: "go" },
      { role: "assistant", content: "", tool_calls: [{ id: "a", type: "function", function: { name: "look", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "a", content: [{ type: "text", text: "shot" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
    ];
    for (let turn = 0; turn < 2; turn++) {
      const res = await fetch(`${proxy}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "main-model", messages }) });
      assert.equal(res.status, 200, "the call goes on without the picture");
      const sent = JSON.stringify(fake.requests.filter((r) => r.method === "POST").at(-1)?.messages);
      assert.ok(!sent.includes("image_url"));
      assert.match(sent, /cannot see/);
    }
  });

  test("an image call with no vision model gets a clear error and does not stop the session", async () => {
    const proxy = await startWithModel({ AUTOPILOT_LISA_VISION_MODELS: "vision-model,vision-model-2" });
    fake.missing.add("vision-model");
    const fell = await chat(proxy, { image: true });
    assert.equal(fell.status, 200);
    assert.equal((fell.body as { model: string }).model, "vision-model-2");

    fake.missing.add("vision-model-2");
    const res = await chat(proxy, { image: true, model: "vision-model" });
    assert.equal(res.status, 400);
    const error = (res.body as { error: { type: string; message: string } }).error;
    assert.equal(error.type, "vision_model_unavailable");
    assert.match(error.message, /No vision model is available on the model endpoint/);
    const view = await getModel();
    assert.equal(view.state, "up");
    assert.equal(view.models?.vision.active, null);
    assert.equal((await chat(proxy)).status, 200, "text calls go on");
  });

  test("a call without images that names the vision model goes to the text model when the model endpoint has no vision model", async () => {
    // Hermes falls back to the vision model after a slow main-model answer, for text calls too.
    const proxy = await startWithModel();
    fake.missing.add("vision-model");
    const res = await chat(proxy, { model: "vision-model" });
    assert.equal(res.status, 200);
    assert.equal((res.body as { model: string }).model, "main-model");
  });
});
