// The pipeline server over Streamable HTTP (issue #52), as Hermes reaches it in the
// pipeline container: the real server started with AUTOPILOT_PIPELINE_LISTEN, called as an
// MCP client with the bearer token, and refused without it.

import assert from "node:assert/strict";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { PipelineHarness } from "./harness.ts";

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
    const again = new Client({ name: "hermes-reconnected", version: "0" });
    await again.connect(new StreamableHTTPClientTransport(new URL(h.url as string), {
      requestInit: { headers: { Authorization: `Bearer ${h.token}` } },
    }));
    try {
      const seen = (await again.callTool({ name: "get_status", arguments: {} })) as CallToolResult;
      assert.equal((seen.structuredContent?.["run"] as { id: string }).id, (status.data["run"] as { id: string }).id);
    } finally {
      await again.close();
    }
  } finally {
    await h.dispose();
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
