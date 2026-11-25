// On-demand start (#105): when launchd starts the stack on the first connection, it must
// also go away once nobody uses it. Every request a local server answers marks the stack
// as in use by touching AUTOPILOT_ACTIVITY_FILE (at most every 30 seconds per process),
// and the pipeline's idle watch runs `scripts/autopilot.sh down` once nothing has touched
// it for a while, no run is running and no Hermes started by the launcher works.

import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, statSync, utimesSync } from "node:fs";

import type { RunStore } from "./store.ts";

const THROTTLE_MS = 30_000;
let lastTouch = 0;

/** Marks the stack as in use now; a no-op without AUTOPILOT_ACTIVITY_FILE. */
export function touchActivity(env: Record<string, string | undefined> = process.env): void {
  const file = env["AUTOPILOT_ACTIVITY_FILE"];
  if (!file) return;
  const now = Date.now();
  if (now - lastTouch < THROTTLE_MS) return;
  lastTouch = now;
  try {
    const t = new Date(now);
    if (existsSync(file)) utimesSync(file, t, t);
    else closeSync(openSync(file, "a", 0o600));
  } catch {
    // Not worth failing a request over; the next one tries again.
  }
}

/** When the stack was last in use: the activity file's time, or `since` when there is none yet. */
export function lastActivity(file: string, since: number): number {
  try {
    return Math.max(statSync(file).mtimeMs, since);
  } catch {
    return since;
  }
}

export interface IdleDownOptions {
  store: RunStore;
  activityFile: string;
  /** How long nothing may have touched the stack before it goes down. */
  idleMs: number;
  /** The launcher's Hermes pid files: while one names a live process, the stack stays up. */
  hermesPidFiles: string[];
  /** The shell command that stops the stack (scripts/autopilot.sh down). */
  command: string;
  checkMs?: number;
  log?: (line: string) => void;
}

/** Starts the idle watch; returns a function that stops it. */
export function watchIdleDown(o: IdleDownOptions): () => void {
  const started = Date.now();
  const log = o.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  let fired = false;
  const tick = (): void => {
    if (fired) return;
    if (o.store.latestRun()?.status === "running") return;
    if (o.hermesPidFiles.some(alive)) return;
    const idle = Date.now() - lastActivity(o.activityFile, started);
    if (idle < o.idleMs) return;
    fired = true;
    log(`idle for ${Math.round(idle / 60_000)} minutes with no run and no Hermes: stopping the stack (${o.command})`);
    const child = spawn("/bin/sh", ["-c", o.command], { detached: true, stdio: "ignore" });
    child.on("error", (error) => log(`idle down failed: ${error.message}`));
    child.unref();
  };
  const timer = setInterval(tick, o.checkMs ?? 60_000);
  timer.unref();
  return () => clearInterval(timer);
}

function alive(file: string): boolean {
  try {
    const pid = Number(readFileSync(file, "utf8").trim());
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
