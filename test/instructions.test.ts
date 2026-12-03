// What the agents are told must not contradict itself. The skills, their references and the
// runbooks are one body of instructions, and an agent that meets two rules for the same
// situation guesses. These tests keep the structure that prevents that: the apply skill is
// written for the pipeline (no manual steps to skip), every tool the instructions name exists,
// every file a skill links exists, and a standing decision has one owner.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { AGENT_TOOLS } from "../src/accounts/browser-proxy.ts";
import { openCore } from "../src/core/core.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string): string => readFileSync(join(root, path), "utf8");

const SKILLS = "hermes/skills";
const RUN = `${SKILLS}/otium-run/SKILL.md`;
const APPLY = `${SKILLS}/apply/SKILL.md`;
const referenceFiles = (): string[] => readdirSync(join(root, SKILLS, "apply/references")).map((f) => `${SKILLS}/apply/references/${f}`);
const runbookFiles = (): string[] => readdirSync(join(root, "runbooks")).map((f) => `runbooks/${f}`);

/** The tools an agent has, and the names of their inputs. */
function offered(t: TestContext): { names: Set<string>; args: Set<string> } {
  const dir = mkdtempSync(join(tmpdir(), "otium-instructions-"));
  const core = openCore(dir);
  t.after(() => {
    core.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const commands = core.commands("agent:test");
  return {
    names: new Set([...commands.map((c) => c.name), ...AGENT_TOOLS]),
    args: new Set(commands.flatMap((c) => Object.keys((c.input["properties"] ?? {}) as object))),
  };
}

test("the apply skill and its references name only tools the agent has, and no step it cannot do", (t) => {
  const { names, args } = offered(t);
  for (const file of [APPLY, ...referenceFiles()]) {
    const text = read(file);
    for (const [, name] of text.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)) {
      // A tool or one of its inputs, or a field of the files the pipeline writes (front matter, library items).
      const field = /^(front_matter|for_app|work_mode|role_type|internship_kind|hours_per_week|duration_months|german_required|english_required|posting_language|cv_lang|cover_letter|send_date|start_date|company_website|job_id|last_name|must_haves|nice_to_haves|letter_company|after_story|mandatory_internship|what_i_did|job_posting)$/.test(name as string);
      assert.ok(names.has(name as string) || args.has(name as string) || field, `${file} names ${name}, which is not a tool or input`);
    }
    // The manual workflow's steps: an agent in a run has no way to do them.
    assert.doesNotMatch(text, /node (src\/)?cv\//, `${file} tells the agent to run a command; the pipeline's tools run them`);
    assert.doesNotMatch(text, /HARD STOP|Wait for (their|the user)|Show the user|Ask the user|ask the user/, `${file} sends the agent to a person; nobody is asked while tailoring`);
    assert.doesNotMatch(text, /\b(create|save|write) `?(applications|library)\//i, `${file} tells the agent to write files; it has no file tools`);
  }
});

test("every tool a runbook tells the agent to call is one it has", (t) => {
  const { names } = offered(t);
  for (const file of runbookFiles()) {
    const rules = read(file).split("\n").filter((line) => !line.startsWith("#")).join("\n");
    for (const [, name] of rules.matchAll(/\b[Cc]all ([a-z]+(?:_[a-z]+)+)/g)) assert.ok(names.has(name as string), `${file} tells the agent to call ${name}`);
    assert.doesNotMatch(rules, /next_application|flag_job|classify_landing|report_site_warning|lookup_answer|get_personal_field/, `${file} names a tool the agent does not have`);
  }
});

test("every file a skill links to exists, and no reference file is orphaned", () => {
  const skills = [RUN, APPLY, ...referenceFiles()];
  const linked = new Set<string>();
  for (const file of skills) {
    for (const [, target] of read(file).matchAll(/\]\(([^)#\s]+\.md)\)/g)) {
      const path = join(dirname(file), target as string);
      linked.add(path);
      assert.ok(existsSync(join(root, path)), `${file} links to ${target}, which does not exist`);
    }
  }
  for (const ref of referenceFiles()) {
    assert.ok(linked.has(ref), `${ref} is linked from no skill or reference: an agent would never find it`);
  }
});

test("the apply skill's tools table lists tools the run skill also uses, in its own order of work", () => {
  const apply = read(APPLY);
  const run = read(RUN);
  for (const tool of ["record_job_posting", "record_fit", "propose_provisional"]) {
    assert.ok(apply.includes(`\`${tool}\``), `the apply skill says when ${tool} is a judgement`);
    assert.ok(run.includes(`\`${tool}\``), `the run skill says when ${tool} is called`);
  }
});

test("a standing decision has one owner: consents live in the run skill and the answer bank, not in the runbooks", () => {
  const run = read(RUN);
  assert.match(run, /talent\s+pool/i, "the run skill states the consent rule");
  for (const file of runbookFiles()) {
    const text = read(file);
    assert.doesNotMatch(text, /talent[- ]pool/i, `${file} restates the talent-pool consent; the run skill owns it`);
    assert.doesNotMatch(text, /marketing consent|newsletter and/i, `${file} restates the marketing consent rule; the run skill owns it`);
  }
});

test("the refusal the browser gives on a human check says what the run skill says", () => {
  for (const [what, text] of [["the refusal", read("src/accounts/human-check.ts")], ["the run skill", read(RUN).replace(/\s+/g, " ")]] as const) {
    assert.match(text, /needs_you/, what);
    assert.match(text, /[Ii]n the way to the form[^."]*employer's own careers (site|page)/, what);
    assert.match(text, /never solve|is the user's to solve/i, what);
  }
});
