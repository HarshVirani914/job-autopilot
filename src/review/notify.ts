// The chat message for a job that needs the user: it says where the browser is, with the link to the
// dashboard, so they can solve it right away. Also announces a run that stopped, and owns the
// channels a message goes out on. Whether the user hears it at all (silent mode) is decided by the
// notifier these are given (src/review/quiet.ts), not here.
//
// Hermes 0.23.1 has one supported way for a process to post a message: `hermes send --to
// <platform[:chat]>`, which delivers to a messaging platform Hermes is configured for (message on
// stdin). It cannot post into a Hermes.app chat; only a Hermes plugin could, by queueing a prompt in
// the session (PluginContext.inject_message), which this stack does not install.
// Settings and their order of precedence: see docs/reference.md.

import { spawn } from "node:child_process";


/** One announcement, for notifiers that show a title and a short line. */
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
  /** The dashboard on the Mac, for example http://127.0.0.1:6090/. */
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
 * A macOS notification through terminal-notifier (`brew install terminal-notifier`),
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
    const n = notice ?? { title: "Otium", message: text.split("\n")[0] ?? text, jobId: null };
    const open = n.jobId ? `${this.#review.replace(/#.*$/, "")}#job=${encodeURIComponent(n.jobId)}` : this.#review;
    const args = [
      "-title", "Otium", "-subtitle", clip(n.title, 120), "-message", clip(n.message, 240),
      "-sound", "default", "-group", `otium-${n.jobId ?? "run"}`, "-open", open,
    ];
    const child = spawn(this.#command, args, { stdio: "ignore" });
    child.on("error", () => osascript(n));
  }
}

/** osascript's notification; the text reaches AppleScript as run arguments, never as code. */
function osascript(n: Notice): void {
  const script = ["on run argv", 'display notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv) sound name "default"', "end run"];
  const child = spawn("osascript", [...script.flatMap((l) => ["-e", l]), "Otium", clip(n.title, 120), clip(n.message, 240)], { stdio: "ignore" });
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

/** A job that now needs the user. */
export interface NeedsYouEvent {
  jobId: string;
  title: string | null;
  company: string | null;
  reason: string;
  url: string | null;
}

const jobName = (j: NeedsYouEvent): string => [j.company, j.title].filter(Boolean).join(", ") || j.jobId;

/** The full message for a job that needs the user. */
export function needsYouMessage(event: NeedsYouEvent, links: ChatLinks): string {
  const lines = [`${jobName(event)} needs you.`, `Reason: ${event.reason}`];
  if (event.url) lines.push(`Page: ${event.url}`);
  lines.push(links.novnc ? `Browser (noVNC): ${links.novnc}` : "Browser: the Chrome window on the Mac", `Dashboard: ${links.review}`);
  return `${lines.join("\n")}\n`;
}

/** Tells the user a job needs them. */
export function announceNeedsYou(notifier: ChatNotifier, links: ChatLinks, event: NeedsYouEvent): void {
  notifier.post(needsYouMessage(event, links), { title: jobName(event), message: `Needs you: ${event.reason}`, jobId: event.jobId });
}

/** What a run ended with, for announceRunStopped. */
export interface StoppedRun {
  dryRun: boolean;
  stopReason: string;
  counts: { submitted: number; needsYou: number; queued: number };
}

/** A run stopped: the reason, the counts, and where to look. */
export function announceRunStopped(notifier: ChatNotifier, links: ChatLinks, end: StoppedRun): void {
  const head = `${end.dryRun ? "Dry run" : "Run"} stopped: ${end.stopReason}.`;
  const { submitted, needsYou, queued } = end.counts;
  const counts = `${submitted} submitted, ${needsYou} need you, ${queued} wait for approval.`;
  notifier.post(`${head}\n${counts}\nDashboard: ${links.review}\n`, { title: head, message: counts, jobId: null });
}
