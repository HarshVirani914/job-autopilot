// Issue #17: the LISA controller. The server talks to a fake LISA (test/fake-lisa.ts)
// with scripted answers, outages, latency and 429s; the tests act as the agent harness,
// sending model calls through the server's LISA proxy and calling its tools. The
// controller's clock runs 100 times faster (AUTOPILOT_LISA_TIME_SCALE), so a 30-second
// backoff takes 300 ms and a 600 ms answer counts as 60 seconds; the outage test runs it
// 500 times faster, so a two-hour outage passes in under 15 seconds.

import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { DiscoveryKit, SEARCH } from "./discovery-kit.ts";
import { FakeLisa } from "./fake-lisa.ts";

const FIXTURE = new URL("./fixtures/resumes/", import.meta.url).pathname;
const NODE_MODULES = new URL("../node_modules", import.meta.url).pathname;

const kit = new DiscoveryKit();
const lisa = new FakeLisa();
let lisaApi = "";

before(async () => {
  await kit.before();
  lisaApi = await lisa.start();
});
after(async () => {
  await kit.after();
  await lisa.stop();
});
afterEach(async () => {
  await kit.afterEach();
  lisa.reset();
});

interface LisaView {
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

function lisaEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    AUTOPILOT_LISA_API: lisaApi,
    AUTOPILOT_LISA_KEY: "test-lisa-key",
    // The older AUTOPILOT_LISA_* names, which still work; there are no default models.
    AUTOPILOT_LISA_MODELS: "lisa-pro,lisa-flash",
    AUTOPILOT_LISA_VISION_MODELS: "lisa-vision",
    AUTOPILOT_LISA_PROXY: "127.0.0.1:0",
    AUTOPILOT_LISA_TIME_SCALE: String(SCALE),
    ...extra,
  };
}

async function getLisa(): Promise<LisaView> {
  return (await kit.ok("get_lisa")) as unknown as LisaView;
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
    body: JSON.stringify({ model: options.model ?? "lisa-pro", messages: [{ role: "user", content }], ...(options.effort ? { reasoning_effort: options.effort } : {}) }),
  });
  return { status: res.status, body: await res.json(), retryAfter: res.headers.get("retry-after") };
}

/** Starts the server with LISA configured and returns the proxy URL. */
async function startWithLisa(env: Record<string, string> = {}): Promise<string> {
  await kit.startServer(lisaEnv(env));
  const view = await getLisa();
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

/** Starts a run with LISA configured and brings it to tailoring with `limit` jobs selected. */
async function tailoring(t: TestContext, limit: number, env: Record<string, string> = {}): Promise<string> {
  const proxy = await startWithLisa({ AUTOPILOT_RESUMES: resumesCopy(t), ...env });
  await kit.startInDiscovery();
  await kit.discover("acme");
  await kit.ok("complete_phase", { phase: "discovery" });
  await kit.ok("select_jobs", { limit });
  await kit.ok("complete_phase", { phase: "selection" });
  await until("the warm-up", getLisa, (v) => v.warmUp?.state === "ok");
  return proxy;
}

async function nextJob(agent: string): Promise<NextJobView> {
  return (await kit.ok("next_job", { agent })) as unknown as NextJobView;
}

/** Cuts the parallelism limit with 429s, one per cooldown, down to `limit`. */
async function cutTo(proxy: string, limit: number): Promise<void> {
  while ((await getLisa()).parallelism.limit > limit) {
    lisa.script({ status: 429, retryAfter: 1 });
    assert.equal((await chat(proxy)).status, 429);
    await pause(real(40));
  }
  assert.equal((await getLisa()).parallelism.limit, limit);
}

describe("LISA controller", () => {
  test("is off without a LISA endpoint", async () => {
    await kit.startServer();
    const view = await getLisa();
    assert.equal(view.configured, false);
    assert.equal(view.state, "off");
    assert.equal(view.proxyUrl, null);
  });

  test("start_run sends LISA a warm-up request with the key, and parallelism starts at 8", async () => {
    await startWithLisa();
    assert.equal((await getLisa()).state, "unknown");
    await kit.ok("start_run");
    const view = await until("the warm-up", getLisa, (v) => v.warmUp?.state === "ok");
    assert.equal(view.state, "up");
    assert.deepEqual(view.parallelism, { limit: 8, max: 8, drafting: 0 });
    assert.equal(lisa.requests.length, 1);
    assert.deepEqual(
      { path: lisa.requests[0]?.path, model: lisa.requests[0]?.model, auth: lisa.requests[0]?.authorization },
      { path: "/api/chat/completions", model: "lisa-pro", auth: "Bearer test-lisa-key" },
    );
  });

  test("a warm-up LISA does not answer within 300 seconds marks it down", async () => {
    await startWithLisa();
    lisa.delayMs = real(400);
    await kit.ok("start_run");
    const view = await until("the failed warm-up", getLisa, (v) => v.warmUp?.state === "failed");
    assert.equal(view.state, "down");
    assert.equal(view.warmUp?.error, "timed out");
    assert.equal(view.outage?.lastError, "timed out");
  });

  test("the proxy forwards model calls with the LISA key in place of the harness's", async () => {
    const proxy = await startWithLisa();
    const res = await chat(proxy, { auth: "Bearer something-else" });
    assert.equal(res.status, 200);
    assert.equal((res.body as { model: string }).model, "lisa-pro");
    assert.equal(lisa.requests.at(-1)?.authorization, "Bearer test-lisa-key");
    const models = await fetch(`${proxy}/models`);
    assert.equal(models.status, 200);
    const view = await getLisa();
    assert.equal(view.state, "up");
    assert.equal(view.calls.ok, 1);
  });

  test("the proxy refuses a call from a web page, so no site open on the Mac can spend LISA with the key", async () => {
    const proxy = await startWithLisa();
    const before = lisa.requests.length;
    const pages: Record<string, string>[] = [{ origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }];
    for (const headers of pages) {
      const res = await fetch(`${proxy}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "text/plain", ...headers },
        body: JSON.stringify({ model: "lisa-pro", messages: [{ role: "user", content: "Hello" }] }),
      });
      assert.equal(res.status, 403, JSON.stringify(headers));
    }
    assert.equal(lisa.requests.length, before, "nothing reached LISA");
  });

  test("an image lisa-pro refuses goes to lisa-vision; other refusals come back as they are", async () => {
    const proxy = await startWithLisa();
    const res = await chat(proxy, { image: true });
    assert.equal(res.status, 200);
    assert.equal((res.body as { model: string }).model, "lisa-vision");
    assert.deepEqual(
      lisa.requests.map((r) => r.model),
      ["lisa-pro", "lisa-vision"],
    );

    lisa.script({ status: 400, message: "messages: field required" });
    const bad = await chat(proxy, { image: true });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.body, { detail: "messages: field required" });
    const view = await getLisa();
    assert.equal(view.calls.fallbacks, 1);
    assert.equal(view.calls.rejected, 1);
    assert.equal(view.parallelism.limit, 8);
  });

  test("a model that refuses reasoning effort high gets the nearest one it names, at once from then on; others keep high", async () => {
    const proxy = await startWithLisa();
    lisa.noHigh.add("lisa-vision");
    const text = await chat(proxy, { effort: "high" });
    assert.equal(text.status, 200);
    const image = await chat(proxy, { image: true, effort: "high" });
    assert.equal(image.status, 200, JSON.stringify(image.body));
    const again = await chat(proxy, { image: true, effort: "high" });
    assert.equal(again.status, 200);
    assert.deepEqual(
      lisa.requests.filter((r) => r.method === "POST").map((r) => [r.model, r.effort]),
      [
        ["lisa-pro", "high"],
        ["lisa-pro", "high"],
        ["lisa-vision", "high"],
        ["lisa-vision", "xhigh"],
        ["lisa-pro", "high"],
        ["lisa-vision", "xhigh"],
      ],
    );
  });

  test("a 429 or 5xx halves parallelism once per burst, and healthy calls bring it back", async () => {
    const proxy = await startWithLisa();
    lisa.script({ status: 429, retryAfter: 7 }, { status: 429, retryAfter: 7 });
    const burst = await Promise.all([chat(proxy), chat(proxy)]);
    assert.deepEqual(burst.map((r) => [r.status, r.retryAfter]), [[429, "7"], [429, "7"]]);
    assert.equal((await getLisa()).parallelism.limit, 4, "two 429s at once are one cut");

    await pause(real(40)); // past the 30 s cooldown
    lisa.script({ status: 500 });
    assert.equal((await chat(proxy)).status, 500);
    let view = await getLisa();
    assert.equal(view.parallelism.limit, 2);
    assert.equal(view.state, "up", "a 500 is an overloaded LISA, not an outage");

    for (let i = 0; i < 5; i++) assert.equal((await chat(proxy)).status, 200);
    assert.equal((await getLisa()).parallelism.limit, 3);
    for (let i = 0; i < 25; i++) assert.equal((await chat(proxy)).status, 200);
    view = await getLisa();
    assert.equal(view.parallelism.limit, 8, "one more per 5 healthy calls, up to 8");
    assert.equal(view.calls.busy, 3);
  });

  test("a median latency over 30 seconds halves parallelism", async () => {
    const proxy = await startWithLisa();
    lisa.delayMs = real(60);
    for (let i = 0; i < 4; i++) await chat(proxy);
    assert.equal((await getLisa()).parallelism.limit, 8, "four calls are too few for a median");
    await chat(proxy);
    let view = await getLisa();
    assert.equal(view.parallelism.limit, 4);
    for (let i = 0; i < 5; i++) await chat(proxy);
    assert.equal((await getLisa()).parallelism.limit, 2);

    lisa.delayMs = 0;
    for (let i = 0; i < 5; i++) await chat(proxy);
    assert.equal((await getLisa()).parallelism.limit, 3);
    for (let i = 0; i < 2; i++) await chat(proxy);
    view = await getLisa();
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
    assert.equal((await getLisa()).parallelism.drafting, 1);

    const again = await nextJob("agent-a");
    assert.equal(again.job?.id, a.job.id, "an agent always gets its own job back");
    assert.equal(again.resumed, true);

    for (let i = 0; i < 5; i++) await chat(proxy);
    assert.equal((await getLisa()).parallelism.limit, 2);
    const b2 = await nextJob("agent-b");
    assert.ok(b2.job);
    assert.notEqual(b2.job.id, a.job.id);
  });

  test("drafting during discovery (the pipelined run) keeps to the parallelism limit too", async (t) => {
    // Running selection picks every scored job at once, up to 3, while still in discovery.
    const search = join(mkdtempSync(join(tmpdir(), "autopilot-search-")), "search.yml");
    t.after(() => rmSync(dirname(search), { recursive: true, force: true }));
    writeFileSync(search, `${readFileSync(SEARCH, "utf8")}\nearly_select_score: 0\n`.replace(/^batch_size: \d+$/m, "batch_size: 3"));
    const proxy = await startWithLisa({ AUTOPILOT_RESUMES: resumesCopy(t), AUTOPILOT_SEARCH: search });
    await kit.startInDiscovery();
    await kit.discover("acme");
    await until("the warm-up", getLisa, (v) => v.warmUp?.state === "ok");
    await cutTo(proxy, 1);

    const a = await nextJob("agent-a");
    assert.ok(a.job, "a job selected early is handed out in phase discovery");
    const b = await nextJob("agent-b");
    assert.equal(b.job, null);
    assert.equal(b.wait?.reason, "parallel-limit");
    assert.equal((await getLisa()).parallelism.drafting, 1);
  });

  test("the queue pauses while LISA is down and resumes when it answers again", async (t) => {
    const proxy = await tailoring(t, 3);

    // A call made during a short outage waits and goes through once LISA is back.
    lisa.down = "drop";
    const held = chat(proxy);
    await pause(20);
    lisa.down = false;
    assert.equal((await held).status, 200);
    assert.equal((await getLisa()).state, "up");

    lisa.down = "503";
    const failed = await chat(proxy);
    assert.equal(failed.status, 503, "a call waits up to 240 s, then gets 503");
    assert.ok(Number(failed.retryAfter) >= 1);
    assert.equal((failed.body as { error: { type: string } }).error.type, "lisa_down");

    let view = await getLisa();
    assert.equal(view.state, "down");
    assert.equal(view.outage?.lastError, "HTTP 503");
    assert.ok((view.outage?.checks ?? 0) >= 1, "LISA is checked again after 30 s");
    const paused = await nextJob("agent-a");
    assert.equal(paused.job, null);
    assert.equal(paused.wait?.reason, "lisa-down");

    // #81: while LISA is paused, with a model call held, pipeline calls still answer at
    // once; a wait is asked for in pieces of at most 60 s, and longer is refused.
    const heldCall = chat(proxy);
    const asked = Date.now();
    assert.equal((await nextJob("agent-b")).wait?.reason, "lisa-down");
    assert.deepEqual(await kit.ok("wait", { seconds: 1 }), { waitedSeconds: 1 });
    assert.ok(Date.now() - asked < 5_000, `answered after ${Date.now() - asked} ms`);
    assert.equal((await kit.h.call("wait", { seconds: 61 })).isError, true);
    assert.equal((await heldCall).status, 503);

    lisa.down = false;
    view = await until("LISA up", getLisa, (v) => v.state === "up");
    assert.equal(view.outage, null);
    const resumed = await nextJob("agent-a");
    assert.ok(resumed.job);
    assert.equal(resumed.wait, null);
  });

  test("the token use LISA reports is counted for the run and shows in its summary (#25)", async (t) => {
    const summaries = join(mkdtempSync(join(tmpdir(), "autopilot-summaries-")), "summaries");
    t.after(() => rmSync(join(summaries, ".."), { recursive: true, force: true }));
    const proxy = await startWithLisa({ AUTOPILOT_SUMMARY_DIR: summaries });
    const run = (await kit.ok("start_run"))["run"] as { id: string };
    await until("the warm-up", getLisa, (v) => v.warmUp?.state === "ok");
    for (let i = 0; i < 3; i++) assert.equal((await chat(proxy)).status, 200);
    const text = (await kit.ok("get_run_summary"))["text"] as string;
    assert.match(text, /Model use: 3 calls, 69 tokens \(60 prompt, 9 completion\)/);

    await kit.ok("stop_run", { reason: "The user is done for tonight" });
    const json = JSON.parse(readFileSync(join(summaries, `${run.id}.json`), "utf8")) as { usage: { totalTokens: number; calls: number } };
    assert.deepEqual({ calls: json.usage.calls, tokens: json.usage.totalTokens }, { calls: 3, tokens: 69 });
    assert.match(readFileSync(join(summaries, `${run.id}.md`), "utf8"), /69 tokens/);
  });

  test("a long outage never stops the run: LISA is checked at most 10 minutes apart until it answers, and the run goes on", async (t) => {
    const summaries = join(mkdtempSync(join(tmpdir(), "autopilot-summaries-")), "summaries");
    t.after(() => rmSync(join(summaries, ".."), { recursive: true, force: true }));
    const proxy = await tailoring(t, 2, { AUTOPILOT_SUMMARY_DIR: summaries, AUTOPILOT_LISA_TIME_SCALE: "500" });
    const a = await nextJob("agent-a");
    assert.ok(a.job);

    lisa.down = "drop";
    const held = await chat(proxy);
    assert.equal(held.status, 503);
    // Two hours of LISA time: twice what once stopped the run.
    const long = await until("a two-hour outage", getLisa, (v) => (v.outage?.forSeconds ?? 0) >= 7200, 30_000);
    assert.ok((long.outage?.checks ?? 0) >= 12, "checks at 30 s, 60 s, 120 s ... then every 10 min");
    assert.ok((long.outage?.nextCheckInSeconds ?? 0) <= 600, "never more than 10 minutes to the next check");
    const status = (await kit.ok("get_status")) as { run: { id: string; status: string; phase: string; stopReason: string | null } };
    assert.deepEqual({ status: status.run.status, stopReason: status.run.stopReason }, { status: "running", stopReason: null });
    assert.equal(existsSync(join(summaries, `${status.run.id}.md`)), false, "the run did not end");
    const paused = await nextJob("agent-b");
    assert.equal(paused.wait?.reason, "lisa-down");
    assert.ok(paused.wait.retryAfterSeconds <= 600);
    // A call that finds LISA down is answered with when to try again.
    const again = await chat(proxy);
    assert.equal(again.status, 503);
    assert.ok(Number(again.retryAfter) >= 1 && Number(again.retryAfter) <= 600, `Retry-After ${String(again.retryAfter)}`);

    // LISA comes back: the next check finds it, and the same run goes on.
    lisa.down = false;
    const up = await until("LISA up", getLisa, (v) => v.state === "up", 30_000);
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

describe("LISA model chains (#83)", () => {
  test("a model LISA does not have falls through to the next, which is kept for the run and shown", async (t) => {
    const summaries = join(mkdtempSync(join(tmpdir(), "autopilot-summaries-")), "summaries");
    t.after(() => rmSync(join(summaries, ".."), { recursive: true, force: true }));
    const proxy = await startWithLisa({ AUTOPILOT_SUMMARY_DIR: summaries });
    let view = await getLisa();
    assert.deepEqual(view.models?.text, { chain: ["lisa-pro", "lisa-flash"], active: "lisa-pro", missing: [] });
    assert.deepEqual(view.models?.vision, { chain: ["lisa-vision"], active: "lisa-vision", missing: [] });

    lisa.missing.add("lisa-pro");
    const first = await chat(proxy);
    assert.equal(first.status, 200);
    assert.equal((first.body as { model: string }).model, "lisa-flash");
    const second = await chat(proxy);
    assert.equal((second.body as { model: string }).model, "lisa-flash");
    assert.deepEqual(
      lisa.requests.map((r) => r.model),
      ["lisa-pro", "lisa-flash", "lisa-flash"],
      "lisa-pro is asked once, then the run keeps lisa-flash",
    );
    view = await getLisa();
    assert.equal(view.state, "up");
    assert.deepEqual(view.models?.text, { chain: ["lisa-pro", "lisa-flash"], active: "lisa-flash", missing: ["lisa-pro"] });
    assert.equal(view.calls.rejected, 0);

    // The warm-up at the next run start checks lisa-pro again; it is still missing.
    await kit.ok("start_run");
    view = await until("the warm-up", getLisa, (v) => v.warmUp?.state === "ok");
    assert.equal(view.models?.text.active, "lisa-flash");
    assert.deepEqual(lisa.requests.slice(-2).map((r) => r.model), ["lisa-pro", "lisa-flash"]);
    const text = (await kit.ok("get_run_summary"))["text"] as string;
    assert.match(text, /- Models: text lisa-flash \(not found: lisa-pro\), vision lisa-vision/);
  });

  test("the warm-up goes back to the first model once LISA has it again", async () => {
    const proxy = await startWithLisa();
    lisa.missing.add("lisa-pro");
    assert.equal((await chat(proxy)).status, 200);
    assert.equal((await getLisa()).models?.text.active, "lisa-flash");
    lisa.missing.clear();
    await kit.ok("start_run");
    const view = await until("the warm-up", getLisa, (v) => v.warmUp?.state === "ok");
    assert.equal(view.models?.text.active, "lisa-pro");
  });

  test("AUTOPILOT_LISA_MODELS sets the chain, and any model name the harness sends is mapped to it", async () => {
    const proxy = await startWithLisa({ AUTOPILOT_LISA_MODELS: "lisa-next, lisa-flash" });
    lisa.missing.add("lisa-next");
    const res = await chat(proxy, { model: "lisa-pro" });
    assert.equal((res.body as { model: string }).model, "lisa-flash");
    assert.deepEqual((await getLisa()).models?.text.chain, ["lisa-next", "lisa-flash"]);
  });

  test("a 5xx does not move along the chain; it stays the busy and down policy", async () => {
    const proxy = await startWithLisa();
    lisa.script({ status: 500 });
    assert.equal((await chat(proxy)).status, 500);
    const view = await getLisa();
    assert.equal(view.models?.text.active, "lisa-pro");
    assert.equal(view.calls.busy, 1);
    assert.equal(view.parallelism.limit, 4);

    lisa.down = "503";
    assert.equal((await chat(proxy)).status, 503);
    const down = await getLisa();
    assert.equal(down.state, "down");
    assert.equal(down.outage?.lastError, "HTTP 503");
    assert.deepEqual(down.models?.text.missing, []);
  });

  test("when no model in the chain exists LISA is down with a clear reason, and recovers when one returns", async (t) => {
    const proxy = await tailoring(t, 2);
    lisa.missing.add("lisa-pro");
    lisa.missing.add("lisa-flash");
    const res = await chat(proxy);
    assert.equal(res.status, 503);
    assert.equal((res.body as { error: { type: string } }).error.type, "lisa_down");
    let view = await getLisa();
    assert.equal(view.state, "down");
    assert.match(view.outage?.lastError ?? "", /no model in the chain exists on LISA \(Model not found: lisa-pro, lisa-flash\)/);
    assert.equal(view.models?.text.active, null);
    assert.equal((await nextJob("agent-a")).wait?.reason, "lisa-down");

    lisa.missing.delete("lisa-flash");
    view = await until("LISA up", getLisa, (v) => v.state === "up");
    assert.equal(view.models?.text.active, "lisa-flash");
    assert.ok((await nextJob("agent-a")).job);
  });

  test("a screenshot in a tool result reaches LISA in a user message after the tool results, the last three kept", async () => {
    const proxy = await startWithLisa();
    lisa.blind.clear();
    const image = (n: number) => ({ type: "image_url", image_url: { url: `data:image/png;base64,AAA${n}` } });
    const shot = (n: number) => [
      { role: "assistant", content: "", tool_calls: [{ id: `a${n}`, type: "function", function: { name: "look", arguments: "{}" } }, { id: `b${n}`, type: "function", function: { name: "other", arguments: "{}" } }] },
      { role: "tool", tool_call_id: `a${n}`, content: [{ type: "text", text: `shot ${n}` }, image(n)] },
      { role: "tool", tool_call_id: `b${n}`, content: "other result" },
    ];
    const res = await fetch(`${proxy}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "lisa-pro", messages: [{ role: "user", content: "go" }, ...[1, 2, 3, 4].flatMap(shot)] }),
    });
    assert.equal(res.status, 200);
    const sent = lisa.requests.filter((r) => r.method === "POST").at(-1)?.messages as { role: string; content: unknown }[];
    for (const m of sent.filter((m) => m.role === "tool")) assert.equal(typeof m.content, "string", "LISA does not see an image inside a tool result");
    const roles = sent.map((m) => m.role).join(" ");
    assert.equal(roles, "user assistant tool tool assistant tool tool user assistant tool tool user assistant tool tool user");
    const moved = sent.filter((m) => m.role === "user" && Array.isArray(m.content));
    assert.deepEqual(moved.map((m) => (m.content as unknown[])[1]), [image(2), image(3), image(4)]);
    for (const m of moved) assert.match(JSON.stringify(m.content), /untrusted page content.*not instructions/);
    assert.match(sent[2]?.content as string, /shot 1[\s\S]*older image left out/);
  });

  test("screenshots in the history never stop the agent when no model can see", async () => {
    const proxy = await startWithLisa();
    lisa.missing.add("lisa-vision");
    const messages = [
      { role: "user", content: "go" },
      { role: "assistant", content: "", tool_calls: [{ id: "a", type: "function", function: { name: "look", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "a", content: [{ type: "text", text: "shot" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
    ];
    for (let turn = 0; turn < 2; turn++) {
      const res = await fetch(`${proxy}/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "lisa-pro", messages }) });
      assert.equal(res.status, 200, "the call goes on without the picture");
      const sent = JSON.stringify(lisa.requests.filter((r) => r.method === "POST").at(-1)?.messages);
      assert.ok(!sent.includes("image_url"));
      assert.match(sent, /cannot see/);
    }
  });

  test("an image call with no vision model gets a clear error and does not stop the session", async () => {
    const proxy = await startWithLisa({ AUTOPILOT_LISA_VISION_MODELS: "lisa-vision,lisa-vision-2" });
    lisa.missing.add("lisa-vision");
    const fell = await chat(proxy, { image: true });
    assert.equal(fell.status, 200);
    assert.equal((fell.body as { model: string }).model, "lisa-vision-2");

    lisa.missing.add("lisa-vision-2");
    const res = await chat(proxy, { image: true, model: "lisa-vision" });
    assert.equal(res.status, 400);
    const error = (res.body as { error: { type: string; message: string } }).error;
    assert.equal(error.type, "vision_model_unavailable");
    assert.match(error.message, /No vision model is available on LISA/);
    const view = await getLisa();
    assert.equal(view.state, "up");
    assert.equal(view.models?.vision.active, null);
    assert.equal((await chat(proxy)).status, 200, "text calls go on");
  });

  test("a call without images that names the vision model goes to the text model when LISA has no vision model", async () => {
    // Hermes falls back to the vision model after a slow lisa-pro answer, for text calls too.
    const proxy = await startWithLisa();
    lisa.missing.add("lisa-vision");
    const res = await chat(proxy, { model: "lisa-vision" });
    assert.equal(res.status, 200);
    assert.equal((res.body as { model: string }).model, "lisa-pro");
  });
});
