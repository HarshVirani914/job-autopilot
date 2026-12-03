// The Claude Code and Codex plugins of the new core: one command installs them, again and
// again, with the same skill text and the service's address, and never the token. The
// harnesses are stand-ins that log what they are asked; nothing of the user's is touched.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";

import { startCore, type Surface } from "./core-kit.ts";

const SKILLS = new URL("../hermes/skills/", import.meta.url).pathname;

/** A home folder and two stand-in harnesses that append their arguments to a log. */
function machine(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "otium-harness-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  mkdirSync(home);
  const log = join(dir, "log");
  writeFileSync(log, "");
  const stand = (name: string): string => {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\necho "${name} $*" >> "${log}"\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const env = { HOME: home, AUTOPILOT_CLAUDE_COMMAND: stand("claude"), AUTOPILOT_CODEX_COMMAND: stand("codex"), AUTOPILOT_PIPELINE_MCP_URL: "http://127.0.0.1:8930/mcp", PLAYWRIGHT_MCP_URL: "http://127.0.0.1:8932/mcp" };
  return { dir, home, env, said: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean) };
}

async function done(surface: Surface, command: string, input: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const answer = await surface.give(command, input);
  assert.equal(answer.refused, null, `${command}: ${answer.refused}`);
  return answer.data;
}

/** Every file under a folder with its text. */
function tree(root: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
    if (statSync(join(root, name)).isFile()) out.set(name, readFileSync(join(root, name), "utf8"));
  }
  return out;
}

const skillText = (): [string, string][] => ["apply", "otium-core"].flatMap((s) => [...tree(join(SKILLS, s))].map(([name, text]): [string, string] => [join(s, name), text]));

test("one command installs the Claude Code plugin, repeatably, without the token in it", async (t) => {
  const m = machine(t);
  const { cli, pipeline } = await startCore(t, { env: m.env });
  const first = await done(cli, "install_plugin", { harness: "claude" });
  await done(cli, "install_plugin", { harness: "claude" });
  const folder = first["folder"] as string;
  const files = tree(folder);
  const mcp = JSON.parse(files.get("plugin/.mcp.json") as string);
  assert.equal(mcp.mcpServers.otium.url, "http://127.0.0.1:8930/core/mcp");
  assert.equal(mcp.mcpServers.browser.url, "http://127.0.0.1:8932/mcp");
  for (const [name, text] of skillText()) assert.equal(files.get(join("plugin", "skills", name)), text, name);
  assert.ok(![...files.values()].some((text) => text.includes(pipeline.token)), "the token is written into the plugin");

  // The header is asked for when the harness connects.
  const helper = mcp.mcpServers.otium.headersHelper as string;
  const header = execFileSync("/bin/sh", ["-c", helper], { env: { PATH: "/usr/bin:/bin", AUTOPILOT_PIPELINE_TOKEN: "abc123" } }).toString();
  assert.deepEqual(JSON.parse(header), { Authorization: "Bearer abc123" });

  const round = [`claude plugin marketplace remove otium-core`, `claude plugin marketplace add ${folder}`, `claude plugin install otium-core@otium-core --scope user`];
  assert.deepEqual(m.said(), [...round, ...round]);
});

test("one command installs for Codex: the same skills, and the token only by the name of a variable", async (t) => {
  const m = machine(t);
  const { cli, http, pipeline } = await startCore(t, { env: m.env });
  await done(http, "install_plugin", { harness: "codex" });
  const again = await done(cli, "install_plugin", { harness: "codex" });
  const skills = join(m.home, ".agents", "skills");
  const files = tree(skills);
  for (const [name, text] of skillText()) assert.equal(files.get(name), text, name);
  assert.ok(![...files.values()].some((text) => text.includes(pipeline.token)));
  assert.deepEqual(m.said().slice(0, 2), ["codex mcp add otium-core --url http://127.0.0.1:8930/core/mcp --bearer-token-env-var AUTOPILOT_PIPELINE_TOKEN", "codex mcp add otium-browser --url http://127.0.0.1:8932/mcp"]);
  assert.ok(again["notes"].join(" ").includes("AUTOPILOT_PIPELINE_TOKEN"), String(again["notes"]));
});

test("a skill of the user's own with the same name is never overwritten", async (t) => {
  const m = machine(t);
  const own = join(m.home, ".agents", "skills", "apply");
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "SKILL.md"), "---\nname: apply\ndescription: my own\n---\nMine.\n");
  const { http } = await startCore(t, { env: m.env });
  assert.equal((await http.give("install_plugin", { harness: "codex" })).refused, `${own} holds a skill that is not Otium's. Move it elsewhere, then install again.`);
  assert.ok(readFileSync(join(own, "SKILL.md"), "utf8").includes("Mine."));
  assert.ok(!existsSync(join(m.home, ".agents", "skills", "otium-core")));
  assert.deepEqual(m.said(), []);
});

test("removing takes out only what the install put there, and a missing harness is named", async (t) => {
  const m = machine(t);
  const { http } = await startCore(t, { env: { ...m.env, AUTOPILOT_CLAUDE_COMMAND: join(m.dir, "nowhere") } });
  assert.match((await http.give("install_plugin", { harness: "claude" })).refused ?? "", /^Claude Code is not found on this computer/);
  await done(http, "install_plugin", { harness: "codex" });
  mkdirSync(join(m.home, ".agents", "skills", "mine"));
  await done(http, "remove_plugin", { harness: "codex" });
  assert.deepEqual(readdirSync(join(m.home, ".agents", "skills")), ["mine"]);
  assert.deepEqual(m.said().slice(2), ["codex mcp remove otium-core", "codex mcp remove otium-browser"]);
});

test("the folder of a plugin holds nothing of the user data directory", async (t) => {
  const m = machine(t);
  const { cli, data } = await startCore(t, { env: m.env });
  const { folder } = await done(cli, "install_plugin", { harness: "claude" });
  assert.ok(!relative(data, folder as string).startsWith(".."));
  assert.deepEqual([...tree(folder as string).keys()].filter((f) => !f.startsWith("plugin/") && !f.startsWith(".claude-plugin/")), []);
});

test("OpenCode gets the same skills and is shown the entry for its own config, which is never written", async (t) => {
  const m = machine(t);
  const config = join(m.home, ".config", "opencode");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "opencode.json"), "{}\n");
  const stand = join(m.dir, "opencode");
  writeFileSync(stand, "#!/bin/sh\n");
  chmodSync(stand, 0o755);
  const { http, pipeline } = await startCore(t, { env: { ...m.env, AUTOPILOT_OPENCODE_COMMAND: stand } });
  const made = await done(http, "install_plugin", { harness: "opencode" });
  const skills = join(m.home, ".agents", "skills");
  for (const [name, text] of skillText()) assert.equal(tree(skills).get(name), text, name);
  const notes = (made["notes"] as string[]).join("\n");
  assert.ok(notes.includes("http://127.0.0.1:8930/core/mcp") && notes.includes("{env:AUTOPILOT_PIPELINE_TOKEN}"), notes);
  assert.ok(!notes.includes(pipeline.token));
  assert.equal(readFileSync(join(config, "opencode.json"), "utf8"), "{}\n");

  // Codex shares the skills folder: taking one out leaves the other its skills.
  await done(http, "install_plugin", { harness: "codex" });
  await done(http, "remove_plugin", { harness: "codex" });
  assert.ok(existsSync(join(skills, "otium-core", "SKILL.md")));
  await done(http, "remove_plugin", { harness: "opencode" });
  assert.ok(!existsSync(join(skills, "otium-core")));
});
