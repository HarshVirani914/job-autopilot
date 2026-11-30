// Silent mode: while the user chose silence (a switch, or quiet hours every day) nothing notifies them,
// whatever the channel (macOS notification, Hermes chat, command). It owns that decision, the list of
// what was held and the one digest told when silence ends. It does not word the notices (notify.ts does)
// and does not stop the work: runs, the review queue and the browser banner go on as always.

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { parseDocument } from "yaml";

import { writeFileAtomic } from "../files/atomic.ts";
import { formatMinutes, loadPipelineConfig, PipelineConfigError, type PipelineConfig } from "../pacing/config.ts";
import { errorMessage } from "../util/error.ts";
import type { ChatNotifier, Notice } from "./notify.ts";

/** Whether the user chose silence at `now`: the switch, or the local time inside the quiet hours. */
export function isSilent(config: PipelineConfig, now: Date): boolean {
  const { silent, quietHours } = config.notifications;
  if (silent) return true;
  if (!quietHours.enabled) return false;
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: config.timezone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const at = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const minute = at("hour") * 60 + at("minute");
  const { start, end } = quietHours;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

/** Why the user hears nothing now, for a status line; null when notifications are on. */
export function silenceReason(config: PipelineConfig, now: Date): string | null {
  if (config.notifications.silent) return "Silent mode is on.";
  if (!isSilent(config, now)) return null;
  const { start, end } = config.notifications.quietHours;
  return `Quiet hours (${formatMinutes(start)} to ${formatMinutes(end)}) are on until ${formatMinutes(end)}.`;
}

interface Held {
  at: string;
  title: string;
  message: string;
}

export interface QuietOptions {
  /** pipeline.yml, read on every notice so a change takes effect at once. */
  configPath: string;
  /** Where held notices wait, one JSON line each. */
  heldPath: string;
  now: () => Date;
}

/**
 * Wraps `inner`: while silent, a notice is written to the held list instead of shown; the first
 * notice after silence ends, or `flush`, tells what was held in one message. An unreadable
 * pipeline.yml counts as not silent: a notice that is missed costs more than one too many.
 */
export class QuietNotifier implements ChatNotifier {
  readonly #inner: ChatNotifier;
  readonly #opts: QuietOptions;

  constructor(inner: ChatNotifier, opts: QuietOptions) {
    this.#inner = inner;
    this.#opts = opts;
  }

  post(text: string, notice?: Notice): void {
    if (this.#silent()) return this.#hold(text, notice);
    this.flush();
    this.#inner.post(text, notice);
  }

  /** Tells the held notices in one message when silence is over; does nothing while it lasts or when nothing is held. */
  flush(): void {
    if (this.#silent()) return;
    const held = readHeld(this.#opts.heldPath);
    if (held.length === 0) return;
    rmSync(this.#opts.heldPath, { force: true });
    const lines = held.slice(-10).map((h) => `- ${h.title}: ${h.message}`);
    const more = held.length > 10 ? [`(${held.length - 10} earlier ones not listed; the dashboard has them all)`] : [];
    const head = held.length === 1 ? "One notice came while you were silent:" : `${held.length} notices came while you were silent:`;
    this.#inner.post(`${[head, ...more, ...lines].join("\n")}\n`, { title: head, message: held.slice(-3).map((h) => h.title).join("; "), jobId: null });
  }

  #silent(): boolean {
    try {
      return isSilent(loadPipelineConfig(this.#opts.configPath), this.#opts.now());
    } catch (error) {
      if (error instanceof PipelineConfigError) return false;
      throw error;
    }
  }

  #hold(text: string, notice?: Notice): void {
    const first = text.split("\n")[0] ?? text;
    const entry: Held = { at: this.#opts.now().toISOString(), title: notice?.title ?? "Otium", message: notice?.message ?? first };
    try {
      mkdirSync(dirname(this.#opts.heldPath), { recursive: true });
      appendFileSync(this.#opts.heldPath, `${JSON.stringify(entry)}\n`);
    } catch (error) {
      process.stderr.write(`silent notice not kept: ${errorMessage(error)}\n`);
    }
  }
}

function readHeld(path: string): Held[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Held];
      } catch {
        return [];
      }
    });
}

/** How many notices wait for the end of silence. */
export function heldCount(heldPath: string): number {
  return readHeld(heldPath).length;
}

export interface SilentChange {
  silent?: boolean;
  /** `false` turns the hours off; otherwise the hours to set (enabled unless stated). */
  quietHours?: false | { enabled?: boolean; start?: string; end?: string };
}

/** Edits the notifications of pipeline.yml in place, comments kept, and checks the file loads before replacing it. */
export function changeNotifications(pipelinePath: string, change: SilentChange): void {
  const doc = existsSync(pipelinePath) ? parseDocument(readFileSync(pipelinePath, "utf8")) : parseDocument("");
  if (change.silent !== undefined) doc.setIn(["notifications", "silent"], change.silent);
  const hours = change.quietHours;
  if (hours === false) doc.setIn(["notifications", "quiet_hours", "enabled"], false);
  else if (hours) {
    if (hours.enabled !== undefined) doc.setIn(["notifications", "quiet_hours", "enabled"], hours.enabled);
    for (const k of ["start", "end"] as const) {
      const v = hours[k];
      if (v === undefined) continue;
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new PipelineConfigError(`quiet hours ${k} is HH:MM, got ${v}.`);
      doc.setIn(["notifications", "quiet_hours", k], v);
    }
  }
  writeFileAtomic(pipelinePath, doc.toString({ lineWidth: 0 }), {
    check: (temp) => {
      try {
        loadPipelineConfig(temp);
      } catch (error) {
        throw new PipelineConfigError(errorMessage(error).replaceAll(temp, pipelinePath));
      }
    },
  });
}
