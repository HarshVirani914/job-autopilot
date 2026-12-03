// The user's own company boards: a pasted address is recognised and read once for a preview,
// saved only when the user adds it, and removed again. The board and the career page are
// local servers.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";

import { startCore, type Surface } from "./core-kit.ts";
import { NOW, PROFILE } from "./fixture-boards.ts";
import { FixtureServer } from "./fixture-server.ts";

async function done(surface: Surface, command: string, input: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const answer = await surface.give(command, input);
  assert.equal(answer.refused, null, `${command}: ${answer.refused}`);
  return answer.data;
}

/** A company's own site: one page that embeds a Greenhouse board, one that names no known system. */
async function careerSite(t: TestContext): Promise<string> {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/careers" ? '<h1>Jobs</h1><script src="https://boards.greenhouse.io/embed/job_board/js?for=scored"></script>' : '<a href="https://example.com/jobs">Jobs</a>');
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function core(t: TestContext) {
  const greenhouse = new FixtureServer();
  const env = { AUTOPILOT_GREENHOUSE_API: `${await greenhouse.start()}/v1`, AUTOPILOT_PROFILE: PROFILE, AUTOPILOT_NOW: NOW };
  t.after(async () => {
    greenhouse.reset();
    await greenhouse.stop();
  });
  return startCore(t, { env });
}

/** The sources the pipeline reads itself: the portals of the job board settings are listed too. */
const keys = async (surface: Surface): Promise<string[]> => (await done(surface, "list_sources"))["sources"].filter((s: any) => s.kind !== "portal").map((s: any) => s.key);
const ADDRESS = "https://boards.greenhouse.io/scored";

test("a supported address previews its postings, and nothing is saved before the user adds it", async (t) => {
  const { http, mcp } = await core(t);
  const preview = await done(http, "preview_board", { url: ADDRESS });
  assert.deepEqual([preview["source"], preview["listed"], preview["postings"]], ["greenhouse:scored", false, 8]);
  assert.ok(preview["sample"].some((p: any) => p.title === "Werkstudent AI Engineering"), JSON.stringify(preview["sample"]));
  assert.deepEqual(await keys(mcp), []);

  const added = (await done(http, "add_board", { url: ADDRESS, company: "Scored GmbH" }))["source"];
  assert.deepEqual([added.key, added.state, added.removable], ["greenhouse:scored", "on", true]);
  assert.deepEqual(await keys(mcp), ["greenhouse:scored"]);
});

test("a career page that embeds a known system is recognised", async (t) => {
  const { http } = await core(t);
  const preview = await done(http, "preview_board", { url: `${await careerSite(t)}/careers` });
  assert.deepEqual([preview["source"], preview["postings"]], ["greenhouse:scored", 8]);
});

test("an address of no known system is refused, naming the systems Otium knows", async (t) => {
  const { http, mcp } = await core(t);
  for (const url of [`${await careerSite(t)}/other`, "not an address"]) {
    const refused = (await http.give("add_board", { url })).refused ?? "";
    assert.match(refused, /^Otium does not know this address\. It reads: Greenhouse, Lever, Ashby, SmartRecruiters, Workday, Personio, Recruitee, JOIN, Workable, softgarden, d\.vinci\./, url);
  }
  assert.deepEqual(await keys(mcp), []);
});

test("a board that is not there is refused, a listed one is not added twice, and one can be removed", async (t) => {
  const { http, mcp } = await core(t);
  assert.match((await http.give("preview_board", { url: "https://boards.greenhouse.io/nowhere" })).refused ?? "", /^greenhouse:nowhere could not be read: board not found/);
  await done(http, "add_board", { url: ADDRESS });
  assert.equal((await done(http, "preview_board", { url: ADDRESS }))["listed"], true);
  assert.equal((await http.give("add_board", { url: ADDRESS })).refused, "greenhouse:scored is already listed.");
  assert.deepEqual(await keys(mcp), ["greenhouse:scored"]);

  await done(http, "remove_board", { source: "greenhouse:scored" });
  assert.deepEqual(await keys(mcp), []);
  assert.equal((await http.give("remove_board", { source: "greenhouse:scored" })).refused, "There is no source greenhouse:scored.");
  assert.equal((await mcp.give("add_board", { url: ADDRESS })).refused, "add_board is not yours to give.");
});
