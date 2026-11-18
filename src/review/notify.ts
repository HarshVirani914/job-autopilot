// The Hermes chat message for a block outside the run window (issue #24, spec story 58):
// when a job needs Harsh while he is awake, he gets a message with the noVNC link and
// the review page, so he can solve it right away.
//
// The message goes through a ChatNotifier. The Hermes adapter (#27) provides the real
// one; until then AUTOPILOT_CHAT_COMMAND names a shell command that gets the message on
// its stdin (the adapter's wiring point, and the tests' fake). Without one the message
// goes to the server's log only.

import { spawn } from "node:child_process";

import type { NeedsYouEvent } from "../applying/apply.ts";
import { loadPipelineConfig } from "../pacing/config.ts";
import { windowAt } from "../pacing/window.ts";

export interface ChatNotifier {
  post(text: string): void;
}

export interface ChatLinks {
  /** noVNC on the Mac, for example http://127.0.0.1:6080/vnc.html. */
  novnc: string;
  /** The review UI on the Mac, for example http://127.0.0.1:6090/. */
  review: string;
}

export const defaultChatLinks: ChatLinks = { novnc: "http://127.0.0.1:6080/vnc.html", review: "http://127.0.0.1:6090/" };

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
  lines.push(`Browser (noVNC): ${links.novnc}`, `Review: ${links.review}`);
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
