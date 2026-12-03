// The three surfaces expose the same commands, inputs and refusals. A command or input added
// to one surface only, or a refusal worded differently on one, fails here.

import assert from "node:assert/strict";
import { test } from "node:test";

import { startCore, type Surface } from "./core-kit.ts";

/** One refusal each: what to do first, then the command that must be refused. */
const REFUSALS: [setup: string[], command: string, input: Record<string, unknown>][] = [
  [[], "stop_run", {}],
  [[], "resume_run", {}],
  [[], "close_run", {}],
  [[], "stop_run", { run_id: "run-9" }],
  [[], "get_status", { verbose: true }],
  [[], "start_run", { dry_run: "maybe" }],
  [[], "frobnicate", {}],
  [[], "preflight", { verbose: true }],
  [["start_run"], "start_run", {}],
  [[], "resume_run", {}],
  [[], "close_run", {}],
  [["stop_run"], "start_run", {}],
  [[], "stop_run", { run_id: "run-1" }],
  [["close_run"], "resume_run", { run_id: "run-1" }],
  [[], "close_run", { run_id: "run-1" }],
  [[], "import_ledger", { verbose: true }],
  [[], "list_ledger", { job_id: "job-9" }],
  [[], "add_application", { company: "Acme" }],
  [[], "add_application", { company: "Acme", role: "Intern", url: "javascript:alert(1)" }],
  [[], "add_application", { company: "Acme", role: "Intern", status: "Dreaming" }],
  [[], "get_job", { job_id: "job-9" }],
  [[], "list_postings", { run_id: "run-9" }],
  [[], "list_postings", { outcome: "lost" }],
  [[], "export_data", { folder: "not/absolute" }],
  [[], "get_board", { verbose: true }],
  [[], "list_needs_you", { verbose: true }],
  [[], "list_applications", { verbose: true }],
  [[], "update_application", { job_id: "job-9", status: "Replied" }],
  [[], "update_application", { job_id: "job-9", follow_up: "soon" }],
  [[], "read_replies", { verbose: true }],
  [[], "list_replies", { verbose: true }],
  [[], "get_letter", { job_id: "job-9" }],
  [[], "list_sources", { verbose: true }],
  [[], "list_searches", { verbose: true }],
  [[], "list_facts", { verbose: true }],
  [[], "list_answers", { verbose: true }],
  [[], "list_provisional", { verbose: true }],
  [[], "list_documents", { verbose: true }],
  [[], "get_fact", { path: "stories/nobody.yml" }],
  [[], "approve_job", { job_id: "job-9" }],
  [[], "skip_job", { job_id: "job-9" }],
  [[], "retry_job", { job_id: "job-9" }],
  [[], "hand_back_job", {}],
  [[], "drop_job", { job_id: "job-9" }],
  [[], "drop_job", { job_id: "job-9", reason: "gone", cause: "boredom" }],
];

/** Refusals of the commands only the user may give, so the agent tools do not have them. */
const USER_REFUSALS: [command: string, input: Record<string, unknown>][] = [
  ["list_job_documents", { job_id: "job-9" }],
  ["get_job_document", { job_id: "job-9", file: "cv.pdf" }],
  ["approve_provisional", { item_id: "nobody" }],
  ["reject_provisional", { item_id: "nobody" }],
  ["save_answer", { question: "", answer: "x" }],
  ["edit_letter", { job_id: "job-9", paragraphs: [{ index: 0, text: "Hello" }] }],
  ["add_board", { url: "not an address" }],
  ["add_search", { site: "monster", keywords: "AI" }],
  ["set_search", { search: "nobody", on: false }],
  ["remove_search", { search: "nobody" }],
  ["preview_board", { url: "not an address" }],
  ["remove_board", { source: "greenhouse:nobody" }],
  ["set_shares", {}],
  ["set_source", { source: "greenhouse:nobody", on: false }],
  ["settle_reply", { reply_id: "mail-9" }],
  ["import_documents", { verbose: true }],
  ["upload_document", { file: "notes.pdf", content: "aGk=" }],
  ["get_document", { file: "nobody.pdf" }],
  ["restore_document", { file: "nobody.pdf", version: 1 }],
  ["set_document_rule", { id: "x", file: "x.pdf", name: "x.pdf" }],
  ["remove_document_rule", { id: "x" }],
  ["set_attachments", { name: "x.pdf", order: ["x"] }],
  ["export_documents", { folder: "relative" }],
  ["list_harnesses", { verbose: true }],
  ["check_harness", { harness: "nobody" }],
  ["get_schedule", { verbose: true }],
  ["set_schedule", { harness: "nobody", days: ["mon"], time: "22:30" }],
  ["remove_schedule", { verbose: true }],
  ["install_plugin", { harness: "nobody" }],
  ["remove_plugin", { harness: "nobody" }],
  ["import_facts", { verbose: true }],
  ["run_retention", { verbose: true }],
  ["save_fact", { path: "../outside.yml", content: "id: x", based_on: 0 }],
  ["restore_fact", { path: "stories/nobody.yml", version: 1 }],
  ["export_facts", { folder: "relative" }],
];
const FOR_USERS = new Set(USER_REFUSALS.map(([command]) => command));

/** Refusals of the commands only an agent may give, so only the agent tools have them. */
const AGENT_REFUSALS: [command: string, input: Record<string, unknown>][] = [
  ["next_task", { verbose: true }],
  ["open_portal_page", { task_id: "read-9" }],
  ["check_portal_listings", { task_id: "read-9" }],
  ["record_portal_postings", { task_id: "read-9" }],
  ["report_portal", { task_id: "read-9", outcome: "done" }],
  ["wait", { seconds: 600 }],
  ["renew_task", { task_id: "task-9" }],
  ["record_job_posting", { task_id: "task-9" }],
  ["run_cv", { task_id: "task-9", command: "fit" }],
  ["record_fit", { task_id: "task-9", verdict: "apply", reason: "fits" }],
  ["build_application", { task_id: "task-9" }],
  ["propose_provisional", { task_id: "task-9" }],
  ["get_account", { task_id: "task-9" }],
  ["fill_password", { task_id: "task-9" }],
  ["account_outcome", { task_id: "task-9" }],
  ["use_reserve_address", { task_id: "task-9" }],
  ["get_verification", { task_id: "task-9" }],
  ["open_board_page", { task_id: "task-9", url: "https://example.test" }],
  ["record_route", { task_id: "task-9", outcome: "found" }],
  ["report_board_block", { task_id: "task-9", block: "login", detail: "x" }],
  ["record_form_value", { task_id: "task-9", field: "x", value: "y", required: false, source: "answers" }],
  ["count_step", { task_id: "task-9", url: "https://example.test" }],
  ["resolve_questions", { task_id: "task-9" }],
  ["ready_to_submit", { task_id: "task-9" }],
  ["record_submission", { task_id: "task-9" }],
  ["report_task", { task_id: "task-9", outcome: "done" }],
];
const FOR_AGENTS = new Set(AGENT_REFUSALS.map(([command]) => command));

test("MCP, HTTP and the CLI list the same commands with the same inputs", async (t) => {
  const { mcp, http, cli } = await startCore(t);
  const listed = async (s: Surface) => (await s.commands()).map((c) => ({ name: c.name, input: c.input })).sort((a, b) => a.name.localeCompare(b.name));
  const all = await listed(mcp);
  const tools = all.filter((c) => !FOR_AGENTS.has(c.name));
  assert.deepEqual(tools.map((c) => c.name), ["add_application", "approve_job", "close_run", "drop_job", "export_data", "get_board", "get_fact", "get_job", "get_letter", "get_status", "hand_back_job", "import_ledger", "list_answers", "list_applications", "list_documents", "list_facts", "list_ledger", "list_needs_you", "list_postings", "list_provisional", "list_replies", "list_searches", "list_sources", "preflight", "read_replies", "resume_run", "retry_job", "skip_job", "start_run", "stop_run", "update_application"]);
  assert.deepEqual(all.filter((c) => FOR_AGENTS.has(c.name)).map((c) => c.name), [...FOR_AGENTS].sort());
  const users = await listed(http);
  assert.deepEqual(users.filter((c) => !FOR_USERS.has(c.name)), tools);
  assert.deepEqual(users.filter((c) => FOR_USERS.has(c.name)).map((c) => c.name), [...FOR_USERS].sort());
  assert.deepEqual(await listed(cli), users);
  const covered = new Set([...REFUSALS.map(([, command]) => command), ...FOR_USERS]);
  assert.deepEqual(users.filter((c) => !covered.has(c.name)), [], "every command needs a refusal below");
});

test("a command only an agent may give is refused on the user's surfaces, and wrong input on the agent tools", async (t) => {
  const { mcp, http, cli } = await startCore(t);
  for (const [command, input] of AGENT_REFUSALS) {
    assert.notEqual((await mcp.give(command, input)).refused, null, command);
    assert.equal((await http.give(command, input)).refused, `${command} is not yours to give.`);
    assert.notEqual((await cli.give(command, input)).refused, null, command);
  }
});

test("a command only the user may give is refused on the agent tools, and the same way on the user's surfaces", async (t) => {
  const { mcp, http, cli } = await startCore(t);
  for (const [command, input] of USER_REFUSALS) {
    assert.equal((await mcp.give(command, input)).refused, `${command} is not yours to give.`);
    const said = (await http.give(command, input)).refused;
    assert.notEqual(said, null, command);
    assert.equal((await cli.give(command, input)).refused, said, command);
  }
});

test("MCP, HTTP and the CLI refuse with the same messages", async (t) => {
  const said: Record<string, (string | null)[]> = {};
  for (const name of ["mcp", "http", "cli"] as const) {
    await t.test(name, async (t) => {
      const surface = (await startCore(t))[name];
      said[name] = [];
      for (const [setup, command, input] of REFUSALS) {
        for (const first of setup) assert.equal((await surface.give(first)).refused, null, first);
        const answer = await surface.give(command, input);
        assert.notEqual(answer.refused, null, `${command} ${JSON.stringify(input)} was carried out`);
        said[name]?.push(answer.refused);
      }
    });
  }
  assert.deepEqual(said["http"], said["mcp"]);
  assert.deepEqual(said["cli"], said["mcp"]);
});
