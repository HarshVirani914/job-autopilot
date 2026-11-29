// Init step "nights": test notification and the nightly schedule. Does not start any
// service; the launcher owns that.

import { readSchedule } from "../../review/schedule.ts";
import { join } from "node:path";
import { type Wizard, install } from "./shared.ts";

const DASHBOARD = "http://127.0.0.1:6090/";

/** Offers a test notification and the nightly run schedule. */
export async function stepNights(w: Wizard): Promise<void> {
  const { ctx, p } = w;
  p.section("Notifications");
  if (ctx.system.which("terminal-notifier")) {
    if (await p.confirm({ message: "Send a test notification? A job that needs you is announced this way.", initial: true })) {
      const out = await ctx.system.run("terminal-notifier", [
        "-title", "Otium", "-message", "Notifications work. A click opens the dashboard.", "-open", DASHBOARD, "-group", "otium-test",
      ]);
      if (out.code === 0) {
        p.note(
          [
            "The first time, macOS asks whether terminal-notifier may show notifications: choose Allow.",
            "Nothing appeared? System Settings > Notifications > terminal-notifier: turn on Allow notifications,",
            "and pick Alerts so a job that needs you stays on screen until you look.",
          ].join("\n"),
          "Check your screen",
        );
      } else {
        p.log("warn", "terminal-notifier did not run; notifications fall back to a plain macOS one that opens nothing.");
      }
    }
  } else {
    p.log("warn", "terminal-notifier is not installed: notifications still appear, but a click does not open the job. Install it with `brew install terminal-notifier`.");
  }

  p.section("Nightly runs");
  const agents = join(ctx.system.home, "Library", "LaunchAgents");
  const current = readSchedule(agents);
  if (current) {
    const keep = await p.select({
      message: `A ${current.mode} run starts every day at ${current.time}.`,
      options: [
        { value: "keep", label: "Keep it" },
        { value: "change", label: "Change the time or mode" },
        { value: "off", label: "Turn it off", hint: "you start each night yourself" },
      ],
    });
    if (keep === "keep") return;
    if (keep === "off") {
      await install(w, "bash", ["scripts/otium.sh", "schedule", "off"]);
      return;
    }
  } else {
    const want = await p.select({
      message: "Start a night by itself every day?",
      options: [
        { value: "no", label: "No, I start each night myself", hint: "otium run, or Start on the dashboard" },
        { value: "yes", label: "Yes, at a time I choose" },
      ],
    });
    if (want === "no") return;
  }
  const time = await p.text({
    message: "Start time (HH:MM, this Mac's time)",
    initial: current?.time ?? "22:30",
    validate: (v) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(v.trim()) ? undefined : "Use HH:MM, for example 22:30."),
  });
  const mode = await p.select<"dry" | "live">({
    message: "Which kind of run?",
    options: [
      { value: "dry", label: "Dry", hint: "stops before every Submit; start here" },
      { value: "live", label: "Live", hint: "submits applications" },
    ],
    initial: current?.mode ?? "dry",
  });
  await install(w, "bash", ["scripts/otium.sh", "schedule", time.trim(), mode]);
  p.log("info", "Your Mac must be awake then (plugged in, with sleep off at night); a run missed while it slept starts when it wakes.");
}
