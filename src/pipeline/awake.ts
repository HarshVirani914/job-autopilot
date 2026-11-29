// Keeps the Mac awake until the run completes (AUTOPILOT_KEEP_AWAKE, set by the launcher):
// while the latest run is running the pipeline holds `caffeinate`, whatever the hour, and
// lets go when the run finishes or is stopped. `-w` ties it to the pipeline, so `down` or
// a crash of the pipeline lets the Mac sleep too. `-s` holds only on AC power.

import { spawn, type ChildProcess } from "node:child_process";

import type { RunStore } from "./store.ts";
import { errorMessage } from "../util/error.ts";

const CHECK_MS = 15_000;

/** Starts the watch; returns a function that stops it and lets the Mac sleep. */
export function watchAwake(store: RunStore, checkMs = CHECK_MS): () => void {
  let holder: ChildProcess | null = null;
  let lastProblem = "";
  const problem = (error: unknown): void => {
    const text = errorMessage(error);
    if (text === lastProblem) return;
    lastProblem = text;
    process.stderr.write(`keep awake: ${text}\n`);
  };
  const release = (): void => {
    holder?.kill();
    holder = null;
  };
  const tick = (): void => {
    try {
      if (store.latestRun()?.status !== "running") return release();
      if (holder) return;
      const child = spawn("caffeinate", ["-i", "-m", "-s", "-w", String(process.pid)], { stdio: "ignore" });
      holder = child;
      // Gone without being let go: the next check takes it again.
      const gone = (): void => {
        if (holder === child) holder = null;
      };
      child.on("exit", gone);
      child.on("error", (error) => {
        gone();
        problem(error);
      });
      child.unref();
    } catch (error) {
      // A locked database is not the end of the run: keep what is held and look again.
      problem(error);
    }
  };
  tick();
  const timer = setInterval(tick, checkMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    release();
  };
}
