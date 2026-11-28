// Install and remove through each agent's own commands (issue #109, section 2). The agent's
// CLI is a recording fake; the files copied are real, in scratch folders.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { installAntigravity, installClaude, installCodex, installOpenCode, uninstallAntigravity, uninstallOpenCode, uninstallClaude, uninstallCodex, type InstallTarget, type Run } from "../src/agents/install.ts";

function recorder(failOn: RegExp | null = null, stderr = "boom") {
  const calls: string[] = [];
  const run: Run = async (command, args, options) => {
    const line = `${command} ${args.join(" ")}${options?.cwd ? ` @${options.cwd}` : ""}`;
    calls.push(line);
    return failOn?.test(line) ? { code: 1, stdout: "", stderr } : { code: 0, stdout: "", stderr: "" };
  };
  return { calls, run };
}

function target(run: Run, over: Partial<InstallTarget> = {}): { t: InstallTarget; root: string } {
  const root = mkdtempSync(join(tmpdir(), "install-"));
  return {
    root,
    t: { command: "claude", scope: "user", work: join(root, "work"), home: join(root, "home"), run, options: { version: "1", pipelineUrl: "http://p/mcp", browserUrl: "http://b/mcp" }, ...over },
  };
}

describe("Claude Code", () => {
  test("adds the marketplace, installs the plugin at the scope, and says the token is asked for", async () => {
    const r = recorder();
    const { t, root } = target(r.run, { scope: "project", project: "/work/proj" });
    try {
      const res = await installClaude(t);
      assert.equal(res.ok, true, res.error ?? "");
      assert.match(r.calls[0] ?? "", /^claude plugin marketplace add .*work @\/work\/proj$/);
      assert.equal(r.calls[1], "claude plugin install job-autopilot@job-autopilot --scope project @/work/proj");
      assert.match(res.todo.join(" "), /pipeline token/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a failed install says which step and what it printed; a project scope needs a folder", async () => {
    const { t, root } = target(recorder(/plugin install/).run);
    try {
      const res = await installClaude(t);
      assert.equal(res.ok, false);
      assert.match(res.error ?? "", /plugin install failed: boom/);
      assert.match((await installClaude({ ...t, scope: "local" })).error ?? "", /needs a project folder/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("removal uses the agent's own uninstall at the same scope", async () => {
    const r = recorder();
    const res = await uninstallClaude({ command: "claude", scope: "user", run: r.run });
    assert.equal(res.ok, true);
    assert.deepEqual(r.calls, ["claude plugin uninstall job-autopilot@job-autopilot --scope user"]);
  });
});

describe("Codex", () => {
  test("copies the skills into ~/.agents/skills, adds both servers, and hands the token variable to the user", async () => {
    const r = recorder();
    const { t, root } = target(r.run, { command: "codex" });
    try {
      const res = await installCodex(t);
      assert.equal(res.ok, true, res.error ?? "");
      assert.ok(existsSync(join(root, "home", ".agents", "skills", "job-autopilot-run", "SKILL.md")));
      assert.deepEqual(r.calls, ["codex mcp add job_autopilot --url http://p/mcp", "codex mcp add browser --url http://b/mcp"]);
      assert.match(res.todo[0] ?? "", /bearer_token_env_var = "AUTOPILOT_PIPELINE_TOKEN"/);
      const gone = await uninstallCodex({ ...t });
      assert.equal(gone.ok, true);
      assert.ok(!existsSync(join(root, "home", ".agents", "skills", "job-autopilot-run")));
      assert.ok(r.calls.includes("codex mcp remove job_autopilot"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a project scope puts the skills in the project and says the servers went to the user config", async () => {
    const { t, root } = target(recorder().run, { command: "codex", scope: "project" });
    try {
      assert.match((await installCodex(t)).error ?? "", /needs a project folder/);
      const proj = join(root, "proj");
      const res = await installCodex({ ...t, project: proj });
      assert.ok(existsSync(join(proj, ".agents", "skills", "apply", "SKILL.md")));
      assert.match(res.todo.join(" "), /user config/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Antigravity", () => {
  test("validates, installs the folder it just built, deletes it afterwards, and removal is agy's own uninstall", async () => {
    const r = recorder();
    const { t, root } = target(r.run, { command: "agy" });
    try {
      const res = await installAntigravity({ ...t, token: "TOK" });
      assert.equal(res.ok, true, res.error ?? "");
      assert.match(r.calls[0] ?? "", /^agy plugin validate .*job-autopilot$/);
      assert.match(r.calls[1] ?? "", /^agy plugin install .*job-autopilot$/);
      assert.ok(!existsSync(t.work), "the folder with the token is gone");
      assert.equal((await uninstallAntigravity({ command: "agy", run: r.run })).ok, true);
      assert.equal(r.calls[2], "agy plugin uninstall job-autopilot");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a failed validation stops before install and still deletes the folder", async () => {
    const r = recorder(/validate/, "bad plugin");
    const { t, root } = target(r.run, { command: "agy" });
    try {
      const res = await installAntigravity({ ...t, token: "TOK" });
      assert.match(res.error ?? "", /plugin validate failed: bad plugin/);
      assert.equal(r.calls.length, 1);
      assert.ok(!existsSync(t.work));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("OpenCode", () => {
  test("copies the skills to ~/.agents/skills, runs no command, and shows an MCP entry that names the token variable, not the token", async () => {
    const r = recorder();
    const { t, root } = target(r.run, { command: "opencode" });
    try {
      const res = await installOpenCode(t);
      assert.equal(res.ok, true, res.error ?? "");
      assert.deepEqual(r.calls, []);
      assert.ok(existsSync(join(root, "home", ".agents", "skills", "job-autopilot-run", "SKILL.md")));
      assert.match(res.todo[0] ?? "", /"type": "remote"[\s\S]*\{env:AUTOPILOT_PIPELINE_TOKEN\}/);
      const gone = await uninstallOpenCode(t);
      assert.ok(!existsSync(join(root, "home", ".agents", "skills", "job-autopilot-run")));
      assert.match(gone.todo[0] ?? "", /Remove the job_autopilot/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
