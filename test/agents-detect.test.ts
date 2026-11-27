// Detection of the user's agents (issue #109, section 1): the platform differences are the
// seam, faked here with a set of files that exist; the module only reads.

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { detectAgents } from "../src/agents/detect.ts";
import { findCommand, realPlatform, type Platform } from "../src/agents/platform.ts";

const fake = (name: Platform["name"], home: string, files: string[], env: Record<string, string> = {}): Platform => ({
  name, home, env, exists: (p) => files.includes(p),
});

describe("finding a command", () => {
  test("macOS finds it on PATH, then in the login-shell folders a service's PATH lacks", () => {
    const onPath = fake("darwin", "/Users/u", ["/usr/bin/claude"], { PATH: "/usr/bin:/bin" });
    assert.equal(findCommand(onPath, "claude"), "/usr/bin/claude");
    const local = fake("darwin", "/Users/u", ["/Users/u/.local/bin/agy"], { PATH: "/usr/bin" });
    assert.equal(findCommand(local, "agy"), "/Users/u/.local/bin/agy");
    assert.equal(findCommand(local, "codex"), null);
  });

  test("Linux uses the same folders without Homebrew", () => {
    const p = fake("linux", "/home/u", ["/opt/homebrew/bin/codex"], { PATH: "/usr/bin" });
    assert.equal(findCommand(p, "codex"), null);
  });

  test("Windows splits PATH on ';', tries PATHEXT and npm's .cmd shim, and knows agy's install folder", () => {
    const home = "C:\\Users\\u";
    const npm = fake("win32", home, ["C:\\Users\\u\\AppData\\Roaming\\npm\\codex.cmd"], { PATH: "C:\\Windows;C:\\Tools", APPDATA: "C:\\Users\\u\\AppData\\Roaming" });
    assert.equal(findCommand(npm, "codex"), "C:\\Users\\u\\AppData\\Roaming\\npm\\codex.cmd");
    const agy = fake("win32", home, ["C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe"], { PATH: "C:\\Windows", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" });
    assert.equal(findCommand(agy, "agy"), "C:\\Users\\u\\AppData\\Local\\agy\\bin\\agy.exe");
    const onPath = fake("win32", home, ["C:\\Tools\\claude.EXE"], { PATH: "C:\\Windows;C:\\Tools", PATHEXT: ".COM;.EXE" });
    assert.equal(findCommand(onPath, "claude"), "C:\\Tools\\claude.EXE");
  });

  test("a command given as a path is checked as given", () => {
    const p = fake("darwin", "/h", ["/opt/x/claude"], { PATH: "" });
    assert.equal(findCommand(p, "/opt/x/claude"), "/opt/x/claude");
    assert.equal(findCommand(p, "/opt/y/claude"), null);
  });
});

describe("detecting the agents", () => {
  test("a machine with nothing reports every agent absent, with no login", () => {
    const reports = detectAgents(fake("darwin", "/Users/u", []));
    assert.deepEqual(reports.map((r) => r.kind), ["hermes", "claude", "codex", "antigravity", "opencode"]);
    assert.ok(reports.every((r) => r.installed === null && r.configDir === null && !r.connected.pipeline));
    assert.equal(reports.find((r) => r.kind === "codex")?.login, "absent");
    assert.equal(reports.find((r) => r.kind === "hermes")?.login, "unknown");
  });

  test("CODEX_HOME and CLAUDE_CONFIG_DIR move the config folder; a login file counts as present without being read", () => {
    const root = mkdtempSync(join(tmpdir(), "agents-"));
    try {
      const codexHome = join(root, "codex-home");
      mkdirSync(codexHome);
      writeFileSync(join(codexHome, "auth.json"), "SECRET-TOKEN-DO-NOT-READ");
      writeFileSync(join(codexHome, "config.toml"), '[mcp_servers.job_autopilot]\nurl = "http://127.0.0.1:8930/mcp"\n');
      const p = realPlatform({ PATH: "", CODEX_HOME: codexHome }, root);
      const codex = detectAgents(p).find((r) => r.kind === "codex")!;
      assert.equal(codex.configDir, codexHome);
      assert.equal(codex.login, "present");
      assert.equal(codex.connected.pipeline, true);
      assert.ok(!JSON.stringify(codex).includes("SECRET"), "the report never carries a login's contents");
      const claude = detectAgents(p).find((r) => r.kind === "claude")!;
      assert.equal(claude.connected.pipeline, false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
