// A board page is opened only with a permit: use_site counts a search page or a job page against the
// board's caps and pacing and gives one permit; the browser proxy takes it when the agent navigates.
// So the caps hold whatever the agent forgets, and search pages have a budget of their own next to
// the job-page views.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { generateX25519Identity } from "age-encryption";

import { pageKind } from "../src/boards/sites.ts";
import { tempDir } from "./applying-kit.ts";
import { DiscoveryKit } from "./discovery-kit.ts";
import { FakeBrowser } from "./fake-browser.ts";

const kit = new DiscoveryKit();
const fake = new FakeBrowser();

before(async () => {
  await kit.before();
  await fake.start();
});
after(async () => {
  await fake.close();
  await kit.after();
});
afterEach(async () => {
  fake.reset();
  await kit.afterEach();
});

const SEARCH = "https://www.linkedin.com/jobs/search/?keywords=KI&location=Deutschland";
const JOB = "https://www.linkedin.com/jobs/view/4002/";

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** The agent's browser behind the proxy, with the permit rule on and the given pipeline.yml body. */
async function agent(t: TestContext, pipeline: string) {
  const dir = tempDir(t, "autopilot-permits-");
  const config = join(dir, "pipeline.yml");
  writeFileSync(config, `${pipeline}`);
  const port = await freePort();
  await kit.startServer({
    AUTOPILOT_PIPELINE: config,
    AUTOPILOT_BOARD_PERMITS: "on",
    AUTOPILOT_VAULT: join(dir, "vault.age"),
    AUTOPILOT_VAULT_KEY: await generateX25519Identity(),
    AUTOPILOT_BROWSER_UPSTREAM: fake.origin,
    AUTOPILOT_BROWSER_PROXY: `127.0.0.1:${port}`,
  });
  await kit.startInDiscovery();
  const client = new Client({ name: "agent", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  t.after(() => client.close());
  return async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
    return { isError: res.isError === true, text: res.content.map((c) => (c.type === "text" ? c.text : "")).join("\n") };
  };
}

const NO_PACING = "pacing:\n  min_gap_seconds: 0\n  max_gap_seconds: 0\n";

describe("which page is which", () => {
  test("search results pages and job pages are told apart on every board", () => {
    assert.equal(pageKind("linkedin", SEARCH), "search");
    assert.equal(pageKind("linkedin", JOB), "view");
    assert.equal(pageKind("xing", "https://www.xing.com/jobs/search?keywords=KI"), "search");
    assert.equal(pageKind("xing", "https://www.xing.com/jobs/hamburg-werkstudent-5001"), "view");
    assert.equal(pageKind("stepstone", "https://www.stepstone.de/jobs/werkstudent-ki/in-deutschland?ag=age_7"), "search");
    assert.equal(pageKind("stepstone", "https://www.stepstone.de/stellenangebote--Werkstudent-123-inline.html"), "view");
    assert.equal(pageKind("indeed", "https://de.indeed.com/jobs?q=KI&l=Deutschland"), "search");
    assert.equal(pageKind("indeed", "https://de.indeed.com/viewjob?jk=abc"), "view");
  });
});

describe("opening a board page needs a permit from use_site", () => {
  test("without one the page is refused and never reaches the browser", async (t) => {
    const browser = await agent(t, NO_PACING);
    const res = await browser("browser_navigate", { url: JOB });
    assert.equal(res.isError, true);
    assert.match(res.text, /opened only after use_site with action view for linkedin succeeded/);
    assert.equal(fake.url, "about:blank");
  });

  test("one use_site call opens exactly one page of its kind", async (t) => {
    const browser = await agent(t, NO_PACING);
    await kit.ok("use_site", { site: "linkedin", action: "view" });
    assert.equal((await browser("browser_navigate", { url: JOB })).isError, false);
    assert.equal(fake.url, JOB);
    // The permit is spent: the next page needs its own.
    assert.equal((await browser("browser_navigate", { url: "https://www.linkedin.com/jobs/view/4003/" })).isError, true);
    assert.equal(fake.url, JOB);
  });

  test("a job-page permit does not open a search page, so the two budgets stay apart", async (t) => {
    const browser = await agent(t, NO_PACING);
    await kit.ok("use_site", { site: "linkedin", action: "view" });
    const res = await browser("browser_navigate", { url: SEARCH });
    assert.equal(res.isError, true);
    assert.match(res.text, /a search results page on linkedin/);
    await kit.ok("use_site", { site: "linkedin", action: "search" });
    assert.equal((await browser("browser_navigate", { url: SEARCH })).isError, false);
  });

  test("browser_tabs new is held to the same rule, and another board's permit does not carry over", async (t) => {
    const browser = await agent(t, NO_PACING);
    await kit.ok("use_site", { site: "xing", action: "view" });
    assert.equal((await browser("browser_tabs", { action: "new", url: JOB })).isError, true);
    assert.equal((await browser("browser_tabs", { action: "new", url: "https://www.xing.com/jobs/hamburg-werkstudent-5001" })).isError, false);
  });

  test("pages that are not a board's are opened freely", async (t) => {
    const browser = await agent(t, NO_PACING);
    assert.equal((await browser("browser_navigate", { url: "https://job-boards.greenhouse.io/mockco/jobs/1001" })).isError, false);
  });
});

describe("LinkedIn's search pages have a budget of their own", () => {
  test("search pages cannot use up the job-page views, and each is capped", async (t) => {
    await agent(t, `caps:\n  linkedin:\n    views: 2\n    searches: 1\n${NO_PACING}`);
    await kit.ok("use_site", { site: "linkedin", action: "search" });
    const second = await kit.h.call("use_site", { site: "linkedin", action: "search" });
    assert.equal(second.isError, true);
    assert.match(second.text, /Cap reached for linkedin: 1 of 1 search-page views/);
    // The job-page views are untouched.
    const seen = (await kit.ok("use_site", { site: "linkedin", action: "view" }))["site"] as { views: { used: number; remaining: number }; searchViews: { used: number } };
    assert.equal(seen.views.used, 1);
    assert.equal(seen.views.remaining, 1);
    assert.equal(seen.searchViews.used, 1);
  });

  test("get_board_searches shows both budgets, with LinkedIn's defaults of 40 views and 16 searches", async (t) => {
    await agent(t, NO_PACING);
    const sites = (await kit.ok("get_board_searches"))["sites"] as { site: string; views: { cap: number | null }; searchViews: { cap: number | null } }[];
    const linkedin = sites.find((s) => s.site === "linkedin");
    assert.deepEqual([linkedin?.views.cap, linkedin?.searchViews.cap], [40, 16]);
    assert.equal(sites.find((s) => s.site === "xing")?.searchViews.cap, null);
  });

  test("every field get_board_searches returns is in its output schema, so a validating client accepts it", async (t) => {
    await agent(t, NO_PACING);
    const result = await kit.ok("get_board_searches");
    const schema = (await kit.h.outputSchema("get_board_searches")) as { properties: { sites: { items: { properties: Record<string, { properties?: object }> } } } };
    const site = schema.properties.sites.items.properties;
    const first = (result["sites"] as Record<string, Record<string, unknown>>[])[0] as Record<string, Record<string, unknown>>;
    assert.deepEqual(Object.keys(first).sort(), Object.keys(site).sort());
    for (const budget of ["views", "searchViews", "applications"]) {
      assert.deepEqual(Object.keys(first[budget] as object).sort(), Object.keys(site[budget]?.properties ?? {}).sort(), budget);
    }
  });
});
