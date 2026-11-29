// Whether the autopilot's services are running, read from the pid files scripts/otium.sh writes
// in runs/services. Reads files only: no port is probed and nothing is started or stopped.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Context } from "./context.ts";

/** The services that make up the stack, in the order they are listed. */
const SERVICES = ["pipeline", "browser", "review", "hermes"] as const;

export interface StackState {
  /** Names of the services whose process is alive. */
  running: string[];
  /** The Mac is held awake (caffeinate) for a run. */
  awake: boolean;
}

function alive(pidFile: string): boolean {
  if (!existsSync(pidFile)) return false;
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Which services run now, and whether the Mac is kept awake. */
export function stackState(ctx: Context): StackState {
  const services = ctx.env["AUTOPILOT_SERVICES_DIR"] ?? join(ctx.root, "runs", "services");
  return {
    running: SERVICES.filter((name) => alive(join(services, `${name}.pid`))),
    awake: alive(join(services, "..", "caffeinate.pid")),
  };
}
