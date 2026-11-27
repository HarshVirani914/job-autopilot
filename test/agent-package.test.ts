// The shared skill source and the packages built from it (issue #109, section 2). The check
// on the real hermes/skills is the one CI runs: a skill that breaks the standard fails here.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { AGY_SKILL_BODY_LIMIT, buildAntigravityPlugin, buildClaudePlugin, buildCodexPackage } from "../src/agents/package.ts";
import { checkSkills, parseSkill, readSkills } from "../src/agents/skills.ts";

const opts = { version: "1.2.3", pipelineUrl: "http://127.0.0.1:8930/mcp", browserUrl: "http://127.0.0.1:8932/mcp" };
const scratch = (): string => mkdtempSync(join(tmpdir(), "pkg-"));

describe("the skill source", () => {
  test("the repository's skills follow the Agent Skills standard", () => {
    assert.deepEqual(checkSkills(), []);
    assert.deepEqual(readSkills().map((s) => s.name), ["apply", "job-autopilot-run"]);
  });

  test("a wrong name, a missing description and an over-long file are each named", () => {
    const dir = scratch();
    try {
      mkdirSync(join(dir, "Bad_Name"));
      writeFileSync(join(dir, "Bad_Name", "SKILL.md"), "---\nname: other\n---\nx\n");
      mkdirSync(join(dir, "long"));
      writeFileSync(join(dir, "long", "SKILL.md"), `---\nname: long\ndescription: d\n---\n${"x\n".repeat(600)}`);
      const problems = checkSkills(dir).join("\n");
      assert.match(problems, /Bad_Name: name is "other" but the folder is "Bad_Name"/);
      assert.match(problems, /Bad_Name: the name must be lowercase/);
      assert.match(problems, /Bad_Name: SKILL.md has no description/);
      assert.match(problems, /long: SKILL.md is \d+ lines/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("front matter parses to name, description and the body", () => {
    assert.deepEqual(parseSkill("---\nname: a\ndescription: Does a thing.\n---\n# T\n"), { name: "a", description: "Does a thing.", body: "# T\n" });
  });
});

describe("the Claude Code package", () => {
  test("a marketplace with one plugin: manifest, token as sensitive user config, both MCP servers, the skills with the harness note", () => {
    const out = scratch();
    try {
      const { plugin } = buildClaudePlugin(out, opts);
      const market = JSON.parse(readFileSync(join(out, ".claude-plugin", "marketplace.json"), "utf8"));
      assert.equal(market.plugins[0].source, "./plugin");
      const manifest = JSON.parse(readFileSync(join(plugin, ".claude-plugin", "plugin.json"), "utf8"));
      assert.equal(manifest.name, "job-autopilot");
      assert.equal(manifest.version, "1.2.3");
      assert.equal(manifest.userConfig.pipeline_token.sensitive, true);
      const mcp = JSON.parse(readFileSync(join(plugin, ".mcp.json"), "utf8"));
      assert.equal(mcp.mcpServers.job_autopilot.headers.Authorization, "Bearer ${user_config.pipeline_token}");
      assert.equal(mcp.mcpServers.browser.url, opts.browserUrl);
      const run = readFileSync(join(plugin, "skills", "job-autopilot-run", "SKILL.md"), "utf8");
      assert.match(run, /^---\nname: job-autopilot-run\n/);
      assert.match(run, /Read this first if you are not Hermes/);
      assert.ok(existsSync(join(plugin, "skills", "apply", "references", "job-posting.md")));
      assert.deepEqual(checkSkills(join(plugin, "skills")), []);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test("no real token is ever written", () => {
    const out = scratch();
    try {
      buildClaudePlugin(out, opts);
      const all = readFileSync(join(out, "plugin", ".mcp.json"), "utf8");
      assert.ok(!/Bearer [A-Za-z0-9]{16,}/.test(all));
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("the Codex package", () => {
  test("skill folders plus `codex mcp add` arguments that name an environment variable, not the token", () => {
    const out = scratch();
    try {
      const p = buildCodexPackage(out, opts);
      assert.ok(existsSync(join(p.skillsDir, "job-autopilot-run", "SKILL.md")));
      assert.deepEqual(p.mcpAdd[0], ["mcp", "add", "job_autopilot", "--url", opts.pipelineUrl]);
      assert.match(p.tokenConfig, /bearer_token_env_var = "AUTOPILOT_PIPELINE_TOKEN"/);
      assert.deepEqual(checkSkills(p.skillsDir), []);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("the Antigravity package", () => {
  test("serverUrl with the literal token in a 0600 file, and the over-long skill points at get_runbook", () => {
    const out = scratch();
    try {
      const { plugin } = buildAntigravityPlugin(out, opts, "TOKEN123");
      const mcp = JSON.parse(readFileSync(join(plugin, "mcp_config.json"), "utf8"));
      assert.equal(mcp.mcpServers.job_autopilot.serverUrl, opts.pipelineUrl);
      assert.equal(mcp.mcpServers.job_autopilot.headers.Authorization, "Bearer TOKEN123");
      assert.equal(statSync(join(plugin, "mcp_config.json")).mode & 0o777, 0o600);
      const run = readFileSync(join(plugin, "skills", "job-autopilot-run", "SKILL.md"), "utf8");
      assert.ok(Buffer.byteLength(run) < AGY_SKILL_BODY_LIMIT, "within what agy loads");
      assert.match(run, /get_runbook[\s\S]*skill run/);
      assert.match(readFileSync(join(plugin, "skills", "apply", "SKILL.md"), "utf8"), /Reading a posting|fit verdict|Apply/i);
      assert.deepEqual(checkSkills(join(plugin, "skills")), []);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
