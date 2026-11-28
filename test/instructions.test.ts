// What the agents are told must not contradict itself. The skills, their references and the
// runbooks are one body of instructions, and an agent that meets two rules for the same
// situation guesses. These tests keep the structure that prevents that: the apply skill is
// written for the pipeline (no manual steps to skip), every tool a skill names exists, every
// file it links exists, and a standing decision has one owner.

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { PipelineHarness } from "./harness.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string): string => readFileSync(join(root, path), "utf8");

const SKILLS = "hermes/skills";
const RUN = `${SKILLS}/job-autopilot-run/SKILL.md`;
const APPLY = `${SKILLS}/apply/SKILL.md`;
const referenceFiles = (): string[] => readdirSync(join(root, SKILLS, "apply/references")).map((f) => `${SKILLS}/apply/references/${f}`);
const runbookFiles = (): string[] => readdirSync(join(root, "runbooks")).map((f) => `runbooks/${f}`);

test("the apply skill and its references name only tools the pipeline has, and no step an agent here cannot do", async () => {
  const pipeline = new PipelineHarness();
  try {
    await pipeline.start();
    const tools = await pipeline.listToolSchemas();
    const names = new Set(tools.map((t) => t.name));
    const args = new Set(tools.flatMap((t) => t.args));
    for (const file of [APPLY, ...referenceFiles()]) {
      const text = read(file);
      for (const [, name] of text.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)) {
        // A pipeline tool or one of its arguments, or a field of the files they write (front matter, library items).
        const field = /^(front_matter|for_app|work_mode|role_type|internship_kind|hours_per_week|duration_months|german_required|english_required|posting_language|cv_lang|cover_letter|send_date|start_date|company_website|job_id|last_name|must_haves|nice_to_haves|letter_company)$/.test(name as string);
        assert.ok(names.has(name as string) || args.has(name as string) || field, `${file} names ${name}, which is not a pipeline tool or argument`);
      }
      // The manual workflow's steps: an agent in the pipeline has no way to do them.
      assert.doesNotMatch(text, /node (src\/)?cv\//, `${file} tells the agent to run a command; the pipeline's tools run them`);
      assert.doesNotMatch(text, /HARD STOP|Wait for (their|the user)|Show the user|Ask the user|ask the user/, `${file} sends the agent to a person; nobody is asked while tailoring`);
      assert.doesNotMatch(text, /\b(create|save|write) `?(applications|library)\//i, `${file} tells the agent to write files; it has no file tools`);
    }
  } finally {
    await pipeline.dispose();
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

test("waiting is one rule: the run skill's Waiting section owns what each wait reason means", () => {
  const run = read(RUN);
  const waiting = run.slice(run.indexOf("## Waiting"), run.indexOf("For a quick look at a run"));
  assert.match(waiting, /`upstream`[\s\S]*ask again at once/, "upstream: ask again at once");
  assert.match(waiting, /`lisa-down`[\s\S]*`wait`\s+tool/, "the other reasons use the wait tool");
  // No other place tells the agent what to do about a wait reason.
  const elsewhere = run.slice(0, run.indexOf("## Waiting")) + run.slice(run.indexOf("For a quick look at a run"));
  assert.doesNotMatch(elsewhere, /ask `next_(job|application)` again at once/, "the briefs point to Waiting instead of restating it");
  assert.doesNotMatch(elsewhere, /wait `wait\.retryAfterSeconds`/, "the briefs point to Waiting instead of restating it");
});

test("a human check has one owner: the run skill's Human checks section", () => {
  const run = read(RUN);
  const section = run.slice(run.indexOf("## Human checks"), run.indexOf("## Waiting"));
  assert.match(section, /Bundesagentur/);
  assert.match(section, /kind\s+`captcha`/);
  // The other mentions point at it; none restates a different rule for the same check.
  const rest = run.replace(section, "");
  assert.doesNotMatch(rest, /A CAPTCHA or security check is never solved: search/, "the routing step restates the rule");
  assert.doesNotMatch(rest, /flag it with kind `captcha` and leave the tab open/, "the applying intro restates the rule");
});

test("the refusal the browser gives on a human check says what the skill's Human checks section says", () => {
  const refusal = read("src/accounts/human-check.ts");
  assert.match(refusal, /On the application form itself, call flag_job with kind captcha/);
  assert.match(refusal, /In the way to the form[^"]*employer's own careers site/);
  assert.doesNotMatch(refusal, /While applying, call flag_job/, "the old split (applying vs following) flags Bundesagentur postings the skill says to search first");
});
