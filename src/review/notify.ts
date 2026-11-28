// The Hermes chat message for a block outside the run window (issue #24, spec story 58):
// when a job needs the user while they are awake, they get a message saying where the browser is,
// with the link to the review page, so they can solve it right away.
//
// The message goes through a ChatNotifier. Hermes 0.23.1 has one supported way for a
// process to post a message: `hermes send --to <platform[:chat]>`, which delivers to a
// messaging platform Hermes is configured for (Telegram, Slack, Signal, ...; message on
// stdin). It cannot post into a Hermes.app chat; only a Hermes plugin could, by queueing a
// prompt in the session (PluginContext.inject_message), which this stack does not install.
// AUTOPILOT_CHAT_TARGET selects `hermes send` and its target (docs/hermes.md).
// AUTOPILOT_NOTIFY=mac (the launcher's default, #102) posts a macOS notification instead,
// which opens the job in the review UI when clicked. Without either the message goes to the
// server's log. AUTOPILOT_CHAT_COMMAND (a shell command that gets the message on stdin)
// takes precedence: the tests' fake, and a hook for anything else.
//
// Besides a job that needs the user, the pipeline announces the jobs the gate queues for their
// approval and the end of a run (#102), all only while the run window is not open.

import { spawn } from "node:child_process";

import type { NeedsYouEvent } from "../applying/apply.ts";
import { loadPipelineConfig } from "../pacing/config.ts";
import { windowAt } from "../pacing/window.ts";

/** One announcement, for notifiers that show a title and a short line (#102). */
export interface Notice {
  /** The headline, for example the job's company and title. */
  title: string;
  /** One line under it: the reason, or what the user can do. */
  message: string;
  /** The job the click opens in the review UI; null opens the review UI itself. */
  jobId: string | null;
}

export interface ChatNotifier {
  /** `text` is the full message; `notice` its short form, for a notification. */
  post(text: string, notice?: Notice): void;
}

export interface ChatLinks {
  /** A remote view of the browser (noVNC), when there is one; empty when Chrome runs on the Mac itself. */
  novnc: string;
  /** The review UI on the Mac, for example http://127.0.0.1:6090/. */
  review: string;
}

export const defaultChatLinks: ChatLinks = { novnc: "", review: "http://127.0.0.1:6090/" };

/** Runs `command` with `sh -c` for every message, the text on its stdin. Never waits for it. */
export class CommandNotifier implements ChatNotifier {
  readonly #command: string;

  constructor(command: string) {
    this.#command = command;
  }

  post(text: string): void {
    const child = spawn("sh", ["-c", this.#command], { stdio: ["pipe", "ignore", "inherit"] });
    child.on("error", (error) => process.stderr.write(`chat message not sent: ${error.message}\n`));
    child.on("exit", (code) => {
      if (code !== 0) process.stderr.write(`chat message command exited with ${String(code)}\n`);
    });
    child.stdin.end(text);
  }
}

/** `hermes send --to <target> --quiet`, the message on stdin. Never waits for it. */
export class HermesSendNotifier implements ChatNotifier {
  readonly #target: string;

  constructor(target: string) {
    this.#target = target;
  }

  post(text: string): void {
    const child = spawn("hermes", ["send", "--to", this.#target, "--quiet"], { stdio: ["pipe", "ignore", "inherit"] });
    child.on("error", (error) => process.stderr.write(`chat message not sent: ${error.message}\n`));
    child.on("exit", (code) => {
      if (code !== 0) process.stderr.write(`hermes send exited with ${String(code)}; the message was not delivered\n`);
    });
    child.stdin.end(text);
  }
}

/**
 * A macOS notification (#102) through terminal-notifier (`brew install terminal-notifier`),
 * whose click opens the job in the review UI; without it, osascript's notification, which
 * opens nothing. Every value goes as an argument, never through a shell. Never waits.
 */
export class MacNotifier implements ChatNotifier {
  readonly #review: string;
  readonly #command: string;

  /** `command` is the terminal-notifier to run (a name on PATH, or a path). */
  constructor(review: string, command = "terminal-notifier") {
    this.#review = review;
    this.#command = command;
  }

  post(text: string, notice?: Notice): void {
    const n = notice ?? { title: "Job Autopilot", message: text.split("\n")[0] ?? text, jobId: null };
    const open = n.jobId ? `${this.#review.replace(/#.*$/, "")}#job=${encodeURIComponent(n.jobId)}` : this.#review;
    const args = [
      "-title", "Job Autopilot", "-subtitle", clip(n.title, 120), "-message", clip(n.message, 240),
      "-sound", "default", "-group", `job-autopilot-${n.jobId ?? "run"}`, "-open", open,
    ];
    const child = spawn(this.#command, args, { stdio: "ignore" });
    child.on("error", () => osascript(n));
  }
}

/** osascript's notification; the text reaches AppleScript as run arguments, never as code. */
function osascript(n: Notice): void {
  const script = ["on run argv", 'display notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv) sound name "default"', "end run"];
  const child = spawn("osascript", [...script.flatMap((l) => ["-e", l]), "Job Autopilot", clip(n.title, 120), clip(n.message, 240)], { stdio: "ignore" });
  child.on("error", (error) => process.stderr.write(`notification not shown: ${error.message}\n`));
}

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/**
 * The notifier the environment asks for: AUTOPILOT_CHAT_COMMAND, else AUTOPILOT_CHAT_TARGET
 * (hermes send), else AUTOPILOT_NOTIFY=mac (AUTOPILOT_TERMINAL_NOTIFIER names the command),
 * else the log.
 */
export function notifierFromEnv(env: Record<string, string | undefined>): ChatNotifier {
  const command = env["AUTOPILOT_CHAT_COMMAND"];
  if (command) return new CommandNotifier(command);
  const target = env["AUTOPILOT_CHAT_TARGET"];
  if (target) return new HermesSendNotifier(target);
  if (env["AUTOPILOT_NOTIFY"] === "mac") {
    return new MacNotifier(env["AUTOPILOT_REVIEW_URL"] ?? defaultChatLinks.review, env["AUTOPILOT_TERMINAL_NOTIFIER"] || "terminal-notifier");
  }
  return new LogNotifier();
}

/** Writes the message to the server's log (stderr), where no chat is wired up. */
export class LogNotifier implements ChatNotifier {
  post(text: string): void {
    process.stderr.write(`[chat] ${text}`);
  }
}

export function needsYouMessage(event: NeedsYouEvent, links: ChatLinks): string {
  const job = [event.company, event.title].filter(Boolean).join(", ") || event.jobId;
  const head = event.kind === "your-turn" ? `Your turn: the form for ${job} is refilled up to where it stopped.` : `${job} needs you.`;
  const lines = [head, `Reason: ${event.reason}`];
  if (event.url) lines.push(`Page: ${event.url}`);
  lines.push(links.novnc ? `Browser (noVNC): ${links.novnc}` : "Browser: the Chrome window on the Mac", `Review: ${links.review}`);
  return `${lines.join("\n")}\n`;
}

/** Whether the run window is open now, when the user is asleep and nothing is announced. An unreadable config counts as closed. */
export function windowOpen(configPath: string, now: () => Date): boolean {
  try {
    const window = windowAt(loadPipelineConfig(configPath), now());
    return window.enabled && window.open;
  } catch {
    // An unreadable config: tell the user rather than stay quiet.
    return false;
  }
}

const jobName = (j: { jobId: string; company: string | null; title: string | null }): string =>
  [j.company, j.title].filter(Boolean).join(", ") || j.jobId;

/**
 * The needsYou hook of the applying tools: posts the message when the run window is not
 * open (closed, or turned off), that is when the user is likely awake. Inside the open
 * window the job waits for the morning review.
 */
export function chatOutsideWindow(
  notifier: ChatNotifier,
  links: ChatLinks,
  configPath: string,
  now: () => Date,
): (event: NeedsYouEvent) => void {
  return (event) => {
    if (windowOpen(configPath, now)) return;
    const message = event.kind === "your-turn" ? "Your turn: the form is refilled. Click to take the tab over." : `Needs you: ${event.reason}`;
    notifier.post(needsYouMessage(event, links), { title: jobName(event), message, jobId: event.jobId });
  };
}

export interface QueuedJob {
  jobId: string;
  company: string | null;
  title: string | null;
  reason: string;
}

/** The gate queued `jobs` for the user's approval (#102): one message for the batch. */
export function announceQueued(notifier: ChatNotifier, links: ChatLinks, configPath: string, now: () => Date, jobs: QueuedJob[]): void {
  if (jobs.length === 0 || windowOpen(configPath, now)) return;
  const lines = [
    jobs.length === 1 ? "A job waits for your approval." : `${jobs.length} jobs wait for your approval.`,
    ...jobs.map((j) => `- ${jobName(j)}: ${j.reason}`),
    `Approve or skip them in the review UI (Queued jobs), then Apply now: ${links.review}#queued`,
  ];
  const first = jobs[0] as QueuedJob;
  notifier.post(`${lines.join("\n")}\n`, {
    title: jobs.length === 1 ? jobName(first) : `${jobs.length} jobs wait for your approval`,
    message: jobs.length === 1 ? `Waits for your approval: ${first.reason}` : jobs.map(jobName).join("; "),
    jobId: null,
  });
}

/** What a run ended with, for announceRunEnd. */
export interface RunEnd {
  dryRun: boolean;
  applyOnly: boolean;
  status: "finished" | "stopped";
  stopReason: string | null;
  counts: { submitted: number; needsYou: number; queued: number };
}

/** A run finished or stopped (#102): the counts, and where to look. */
export function announceRunEnd(notifier: ChatNotifier, links: ChatLinks, configPath: string, now: () => Date, end: RunEnd): void {
  if (windowOpen(configPath, now)) return;
  const kind = end.applyOnly ? "Apply-now run" : end.dryRun ? "Dry run" : "Run";
  const head = end.status === "finished" ? `${kind} finished.` : `${kind} stopped${end.stopReason ? `: ${end.stopReason}` : ""}.`;
  const { submitted, needsYou, queued } = end.counts;
  const counts = `${submitted} submitted, ${needsYou} need you, ${queued} wait for approval.`;
  notifier.post(`${head}\n${counts}\nReview: ${links.review}\n`, { title: head, message: counts, jobId: null });
}
