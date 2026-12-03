// Init step "nights": a test notification and Hermes's scheduled run. Reads the launchd job the
// launcher writes and changes it only through the launcher. It starts no service.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { DAYS, type Day } from "../../core/schedule.ts";
import { type Wizard, install } from "./shared.ts";

const DASHBOARD = "http://127.0.0.1:6090/";

/** The job `scripts/otium.sh schedule` wrote, or null when there is none or it cannot be read. */
function readSchedule(launchAgents: string): { time: string; mode: "dry" | "live"; days: Day[] } | null {
  const file = join(launchAgents, "dev.otium.nightly.plist");
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8");
  const hour = /<key>Hour<\/key><integer>(\d+)<\/integer>/.exec(text)?.[1];
  const minute = /<key>Minute<\/key><integer>(\d+)<\/integer>/.exec(text)?.[1];
  const mode = /<string>nightly<\/string><string>(dry|live)<\/string>/.exec(text)?.[1] as "dry" | "live" | undefined;
  if (hour === undefined || minute === undefined || !mode) return null;
  // launchd's Weekday: 1 is Monday ... 6 Saturday, 0 and 7 Sunday; no Weekday key means every day.
  const weekdays = [...text.matchAll(/<key>Weekday<\/key><integer>(\d+)<\/integer>/g)].map((m) => Number(m[1]) % 7);
  const days = weekdays.length === 0 ? [...DAYS] : DAYS.filter((_, i) => weekdays.includes((i + 1) % 7));
  return { time: `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`, mode, days };
}

/** The days of a schedule in words: every day, weekdays, weekends or the days. */
function daysWords(days: readonly Day[]): string {
  if (days.length === DAYS.length) return "every day";
  if (days.length === 5 && !days.includes("sat") && !days.includes("sun")) return "on weekdays";
  if (days.length === 2 && days.includes("sat") && days.includes("sun")) return "on weekends";
  return `on ${days.join(", ")}`;
}

/** Offers a test notification and the scheduled run. */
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

  p.section("Scheduled runs");
  const agents = join(ctx.system.home, "Library", "LaunchAgents");
  const current = readSchedule(agents);
  if (current) {
    const keep = await p.select({
      message: `A ${current.mode} run starts ${daysWords(current.days)} at ${current.time}.`,
      options: [
        { value: "keep", label: "Keep it" },
        { value: "change", label: "Change the time or mode" },
        { value: "off", label: "Turn it off", hint: "you start each run yourself" },
      ],
    });
    if (keep === "keep") return;
    if (keep === "off") {
      await install(w, "bash", ["scripts/otium.sh", "schedule", "off"]);
      return;
    }
  } else {
    const want = await p.select({
      message: "Start a run by itself at a time you choose?",
      options: [
        { value: "no", label: "No, I start each run myself", hint: "otium run, or Start on the dashboard" },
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
  const days = await p.select<"daily" | "weekdays" | "weekends">({
    message: "On which days?",
    options: [
      { value: "daily", label: "Every day" },
      { value: "weekdays", label: "Weekdays" },
      { value: "weekends", label: "Weekends" },
    ],
    initial: "daily",
  });
  const mode = await p.select<"dry" | "live">({
    message: "Which kind of run?",
    options: [
      { value: "dry", label: "Dry", hint: "stops before every Submit; start here" },
      { value: "live", label: "Live", hint: "submits applications" },
    ],
    initial: current?.mode ?? "dry",
  });
  await install(w, "bash", ["scripts/otium.sh", "schedule", time.trim(), mode, ...(days === "daily" ? [] : [days])]);
  p.log("info", "Your Mac must be awake then (plugged in, with sleep off); a run missed while it slept starts when it wakes. Change it any time with `otium schedule`.");
}
