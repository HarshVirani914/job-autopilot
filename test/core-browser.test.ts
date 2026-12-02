// Who may use the browser while both pipelines share one service: a running run on the new core
// has it whatever the current pipeline's last run was left as, and a stopped core run keeps the
// agent off it. Driven through the agent tools and the browser proxy.

import assert from "node:assert/strict";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { generateX25519Identity } from "age-encryption";

import { tempDir } from "./applying-kit.ts";
import { startCore } from "./core-kit.ts";
import { FakeBrowser } from "./fake-browser.ts";

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

test("a run on the new core has the browser although the current pipeline's last run is stopped, and loses it when stopped", async (t) => {
  const fake = new FakeBrowser();
  await fake.start();
  t.after(() => fake.close());
  const port = await freePort();
  const kit = await startCore(t, {
    env: {
      AUTOPILOT_BROWSER_UPSTREAM: fake.origin,
      AUTOPILOT_BROWSER_PROXY: `127.0.0.1:${port}`,
      // The proxy redacts with the vault's passwords: an empty one, never the checkout's.
      AUTOPILOT_VAULT: join(tempDir(t, "otium-core-browser-"), "vault.age"),
      AUTOPILOT_VAULT_KEY: await generateX25519Identity(),
    },
  });
  const browser = new Client({ name: "agent", version: "0" });
  await browser.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  t.after(() => browser.close());
  const open = async (): Promise<string | null> => {
    const res = (await browser.callTool({ name: "browser_navigate", arguments: { url: "https://jobs.example.test/1" } })) as CallToolResult;
    return res.isError ? res.content.map((c) => (c.type === "text" ? c.text : "")).join("\n") : null;
  };

  assert.equal((await kit.pipeline.call("start_run", { dry_run: true })).isError, false);
  assert.equal((await kit.pipeline.call("stop_run", { reason: "the user stopped it" })).isError, false);
  assert.match((await open()) ?? "", /is stopped.*do not use the browser/);

  assert.equal((await kit.mcp.give("start_run", { dry_run: true })).refused, null);
  assert.equal(await open(), null);

  assert.equal((await kit.mcp.give("stop_run")).refused, null);
  assert.match((await open()) ?? "", /do not use the browser/);
});
