// The pipeline server over Streamable HTTP (issue #52), as Hermes reaches it in the
// pipeline container: the real server started with AUTOPILOT_PIPELINE_LISTEN, called as an
// MCP client with the bearer token, and refused without it.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { parse, stringify } from "yaml";

import { DiscoveryKit, SEARCH } from "./discovery-kit.ts";
import { PipelineHarness } from "./harness.ts";

/** A second MCP client on the same endpoint, as a reconnected Hermes or a delegated agent. */
async function secondClient(h: PipelineHarness): Promise<{ call: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>; close: () => Promise<void> }> {
  const client = new Client({ name: "hermes-second", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(h.url as string), {
    requestInit: { headers: { Authorization: `Bearer ${h.token}` } },
  }));
  return {
    call: async (name, args = {}) => {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      const first = res.content[0];
      assert.notEqual(res.isError, true, first?.type === "text" ? first.text : name);
      return res.structuredContent ?? {};
    },
    close: () => client.close(),
  };
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "intruder", version: "0" } },
};

async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });
}

test("with the token, an MCP client lists and calls the pipeline tools over HTTP", async () => {
  const h = new PipelineHarness({}, { transport: "http" });
  try {
    await h.start();
    assert.match(h.url ?? "", /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const tools = await h.listTools();
    assert.ok(tools.includes("start_run") && tools.includes("get_status"), tools.join(", "));
    const started = await h.call("start_run", { dry_run: true });
    assert.equal(started.isError, false, started.text);
    const status = await h.call("get_status");
    assert.equal((status.data["run"] as { dryRun: boolean }).dryRun, true);

    // A second client (Hermes reconnecting) gets its own session over the same state.
    const again = await secondClient(h);
    try {
      const seen = await again.call("get_status");
      assert.equal((seen["run"] as { id: string }).id, (status.data["run"] as { id: string }).id);
    } finally {
      await again.close();
    }
  } finally {
    await h.stop();
  }
});

test("an MCP call without the token, or with a wrong one, is refused before it reaches a tool", async () => {
  const h = new PipelineHarness({}, { transport: "http" });
  try {
    await h.start();
    const url = h.url as string;
    const attempts: Record<string, string>[] = [
      {},
      { authorization: "Bearer wrong-token-of-the-same-sort-0000000000000000000000000000000000" },
      { authorization: `Bearer ${h.token}x` },
      { authorization: `Basic ${h.token}` },
      { authorization: h.token },
    ];
    for (const headers of attempts) {
      const res = await post(url, INITIALIZE, headers);
      assert.equal(res.status, 401, JSON.stringify(headers));
      assert.match(res.headers.get("www-authenticate") ?? "", /^Bearer/);
      assert.equal(res.headers.get("mcp-session-id"), null);
    }

    // A tool call carrying a live session id but no token is refused too.
    const ok = await post(url, INITIALIZE, { authorization: `Bearer ${h.token}` });
    assert.equal(ok.status, 200);
    const session = ok.headers.get("mcp-session-id");
    assert.ok(session);
    await ok.body?.cancel();
    const call = await post(url, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "start_run", arguments: {} } }, { "mcp-session-id": session });
    assert.equal(call.status, 401);
    const status = await h.call("get_status");
    assert.equal(status.data["run"], null, "no run was started by the refused call");

    // Only /mcp is served.
    const other = await fetch(url.replace(/\/mcp$/, "/"), { headers: { authorization: `Bearer ${h.token}` } });
    assert.equal(other.status, 404);
  } finally {
    await h.dispose();
  }
});

test("the server refuses to serve HTTP without a token, or with a short one", async () => {
  for (const token of ["", "short-token"]) {
    const h = new PipelineHarness({ AUTOPILOT_PIPELINE_TOKEN: token }, { transport: "http" });
    try {
      await assert.rejects(h.start(), /AUTOPILOT_PIPELINE_TOKEN/);
    } finally {
      await h.dispose();
    }
  }
});

test("every session shares the process's background discovery: a read one session started is seen, not restarted, from another", async (t) => {
  const kit = new DiscoveryKit();
  await kit.before();
  const dir = mkdtempSync(join(tmpdir(), "autopilot-http-search-"));
  t.after(async () => {
    await kit.afterEach();
    await kit.after();
    rmSync(dir, { recursive: true, force: true });
  });
  // One Lever board, held, so the read stays in flight.
  const search = join(dir, "search.yml");
  writeFileSync(search, stringify({ ...(parse(readFileSync(SEARCH, "utf8")) as Record<string, unknown>), sources: [{ system: "lever", board: "acme" }] }));
  await kit.startServer({ AUTOPILOT_SEARCH: search }, { transport: "http" });
  const release = kit.servers.lever.hold();
  t.after(release);

  await kit.startInDiscovery();
  assert.equal((await kit.ok("start_discovery"))["state"], "reading");

  const other = await secondClient(kit.h);
  try {
    assert.equal((await other.call("get_discovery"))["state"], "reading");
    assert.equal((await other.call("start_discovery"))["state"], "reading", "the read in flight is followed, not started twice");
  } finally {
    await other.close();
  }
});

test("a call in flight keeps its session: opening many more sessions closes only idle ones (#81)", async (t) => {
  // Closing the oldest session dropped the answer of a call still running on it, and the
  // client waited out its whole tool timeout (Hermes: 400 s) for a 3-second wait.
  const h = new PipelineHarness({}, { transport: "http" });
  t.after(() => h.stop());
  await h.start();
  const idle = await secondClient(h);
  await idle.call("get_status");
  const busy = await secondClient(h);
  const held = busy.call("wait", { seconds: 2 });
  const others: Awaited<ReturnType<typeof secondClient>>[] = [idle, busy];
  t.after(() => Promise.all(others.map((o) => o.close().catch(() => undefined))));
  for (let i = 0; i < 70; i++) others.push(await secondClient(h));
  assert.deepEqual(await held, { waitedSeconds: 2 });
  await busy.call("get_status");
  await assert.rejects(idle.call("get_status"), /expired session/);
});

/** A raw request with any Host header (fetch does not let a caller set one). */
function rawPost(url: string, headers: Record<string, string>): Promise<number> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end(JSON.stringify(INITIALIZE));
  });
}

test("a request from a web page is refused before the token is looked at: an Origin header, a cross-site fetch, or a foreign Host (DNS rebinding)", async () => {
  const h = new PipelineHarness({}, { transport: "http" });
  try {
    await h.start();
    const url = h.url as string;
    const auth = { Authorization: `Bearer ${h.token}` };
    const pages: Record<string, string>[] = [{ origin: "https://evil.example" }, { origin: "null" }, { "sec-fetch-site": "cross-site" }];
    for (const headers of pages) {
      const res = await post(url, INITIALIZE, { ...auth, ...headers });
      assert.equal(res.status, 403, JSON.stringify(headers));
      assert.match(await res.text(), /Requests from web pages are refused/);
    }
    const port = new URL(url).port;
    assert.equal(await rawPost(url, { ...auth, host: `evil.example:${port}` }), 403);
    assert.equal(await rawPost(url, { ...auth, host: `localhost:${port}`, accept: "application/json, text/event-stream" }), 200);
    // Hermes and Node's fetch send no Origin: the token decides, as before.
    assert.equal((await post(url, INITIALIZE, auth)).status, 200);
  } finally {
    await h.dispose();
  }
});

async function freePort(): Promise<number> {
  const { createServer } = await import("node:net");
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test("behind launchd (#105) the port a request is relayed from counts as the server's own Host; any other is still refused", async () => {
  const port = await freePort();
  const front = port === 65000 ? 64999 : 65000;
  const h = new PipelineHarness({ AUTOPILOT_PIPELINE_LISTEN: `127.0.0.1:${port}`, AUTOPILOT_FRONT_PORTS: `${port}:${front}` }, { transport: "http" });
  try {
    await h.start();
    const url = h.url as string;
    const auth = { Authorization: `Bearer ${h.token}`, accept: "application/json, text/event-stream" };
    assert.equal(await rawPost(url, { ...auth, host: `127.0.0.1:${front}` }), 200);
    assert.equal(await rawPost(url, { ...auth, host: `127.0.0.1:${front - 1}` }), 403);
    assert.equal(await rawPost(url, { ...auth, host: `evil.example:${front}` }), 403);
  } finally {
    await h.dispose();
  }
});

test("on-demand (#105): requests mark the stack in use; with no run running and no Hermes it stops itself once idle, never during a run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-idle-"));
  const activity = join(dir, "activity");
  const env = (marker: string): Record<string, string> => ({
    AUTOPILOT_ACTIVITY_FILE: activity,
    AUTOPILOT_IDLE_DOWN_SECONDS: "1",
    AUTOPILOT_IDLE_DOWN_COMMAND: `touch '${marker}'`,
    AUTOPILOT_HERMES_PID_FILES: join(dir, "hermes.pid"),
  });
  const { existsSync } = await import("node:fs");
  // A run is running: the stack stays up however long nothing happens.
  const during = join(dir, "during");
  const busy = new PipelineHarness(env(during), { transport: "http" });
  try {
    await busy.start();
    assert.equal((await busy.call("start_run")).isError, false);
    assert.ok(existsSync(activity), "the requests touched the activity file");
    await sleep(2500);
    assert.equal(existsSync(during), false, "nothing is stopped during a run");
  } finally {
    await busy.dispose();
  }
  // No run running, no Hermes: once idle, the down command runs, once.
  const idle = join(dir, "idle");
  const quiet = new PipelineHarness(env(idle), { transport: "http" });
  try {
    await quiet.start();
    for (let i = 0; i < 60 && !existsSync(idle); i++) await sleep(100);
    assert.ok(existsSync(idle), "the stack stopped itself");
  } finally {
    await quiet.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
