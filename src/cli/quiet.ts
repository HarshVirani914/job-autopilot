// `otium quiet`: silent mode from the terminal (and the menu bar item): on, off, hours, status. It edits
// the notifications of pipeline.yml, which every running service reads on each notice, so no restart.

import { loadPipelineConfig, formatMinutes } from "../pacing/config.ts";
import { changeNotifications, silenceReason } from "../review/quiet.ts";
import { errorMessage } from "../util/error.ts";

const USAGE = `otium quiet [on|off|status]
  on                   stay silent until you turn it off
  off                  notify again (what was held is told once, within a minute)
  hours HH:MM HH:MM    be silent between these times every day, for example: otium quiet hours 23:00 08:00
  hours off            no daily quiet hours
  status               whether you would hear a notice now\n`;

/** Runs `otium quiet` on the pipeline.yml at `pipelinePath`; returns the exit code. */
export function runQuiet(args: string[], pipelinePath: string, now: Date, out: (line: string) => void, err: (line: string) => void): number {
  const [action = "status", from, to] = args;
  try {
    if (action === "on" || action === "off") {
      changeNotifications(pipelinePath, { silent: action === "on" });
    } else if (action === "hours") {
      if (from === "off") changeNotifications(pipelinePath, { quietHours: false });
      else if (from && to) changeNotifications(pipelinePath, { quietHours: { enabled: true, start: from, end: to } });
      else {
        err(USAGE);
        return 2;
      }
    } else if (action !== "status") {
      err(USAGE);
      return 2;
    }
    const config = loadPipelineConfig(pipelinePath);
    const { silent, quietHours } = config.notifications;
    const reason = silenceReason(config, now);
    out(reason ?? "Notifications are on.");
    if (!silent && quietHours.enabled && !reason) out(`Quiet hours are set: ${formatMinutes(quietHours.start)} to ${formatMinutes(quietHours.end)} (${config.timezone}).`);
    return 0;
  } catch (error) {
    err(`${errorMessage(error)}\n`);
    return 1;
  }
}
