// The Hermes chat message for a block outside the run window (issue #24, spec story 58):
// when a job needs Harsh while he is awake, he gets a message saying where the browser is,
// with the link to the review page, so he can solve it right away.
//
// The message goes through a ChatNotifier. Hermes 0.23.1 has one supported way for a
// process to post a message: `hermes send --to <platform[:chat]>`, which delivers to a
// messaging platform Hermes is configured for (Telegram, Slack, Signal, ...; message on
// stdin). It cannot post into a Hermes.app chat; only a Hermes plugin could, by queueing a
// prompt in the session (PluginContext.inject_message), which this stack does not install.
// AUTOPILOT_CHAT_TARGET selects `hermes send` and its target (docs/hermes.md). Without it
// the message goes to the server's log. AUTOPILOT_CHAT_COMMAND (a shell command that gets
// the message on stdin) takes precedence: the tests' fake, and a hook for anything else.

import { spawn } from "node:child_process";

import type { NeedsYouEvent } from "../applying/apply.ts";
import { loadPipelineConfig } from "../pacing/config.ts";
import { windowAt } from "../pacing/window.ts";

export interface ChatNotifier {
  post(text: string): void;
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

/** The notifier the environment asks for: AUTOPILOT_CHAT_COMMAND, else AUTOPILOT_CHAT_TARGET (hermes send), else the log. */
export function notifierFromEnv(env: Record<string, string | undefined>): ChatNotifier {
  const command = env["AUTOPILOT_CHAT_COMMAND"];
  if (command) return new CommandNotifier(command);
  const target = env["AUTOPILOT_CHAT_TARGET"];
  if (target) return new HermesSendNotifier(target);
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

/**
 * The needsYou hook of the applying tools: posts the message when the run window is not
 * open (closed, or turned off), that is when Harsh is likely awake. Inside the open
 * window the job waits for the morning review.
 */
export function chatOutsideWindow(
  notifier: ChatNotifier,
  links: ChatLinks,
  configPath: string,
  now: () => Date,
): (event: NeedsYouEvent) => void {
  return (event) => {
    let open = false;
    try {
      const window = windowAt(loadPipelineConfig(configPath), now());
      open = window.enabled && window.open;
    } catch {
      // An unreadable config: tell Harsh rather than stay quiet.
    }
    if (!open) notifier.post(needsYouMessage(event, links));
  };
}
