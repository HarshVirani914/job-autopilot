#!/usr/bin/env node
// `job-autopilot`: the one command for setting up and running the autopilot. The guided
// setup and the checks live here; starting and stopping the services is handed to
// scripts/autopilot.sh, which stays the process manager.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { formatChecks, runChecks } from "./checks.ts";
import { loadBoards } from "../boards/config.ts";
import { SITES, type Site } from "../boards/sites.ts";
import { loadContext, type Context } from "./context.ts";
import { runLogin } from "./login.ts";
import { openBoardBrowser, profileInUse } from "./login-browser.ts";
import { runInit, stepId, STEPS } from "./init.ts";
import { Cancelled, clackPrompter } from "./prompter.ts";
import { macSystem } from "./system.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const REVIEW_URL = "http://127.0.0.1:6090";

const HELP = `job-autopilot: finds jobs, tailors your CV and applies overnight.

Setup
  init [step]          guided setup; run again to change anything
                       steps: ${STEPS.join(", ")}
  doctor [--offline]   check the setup (--offline: no sign-in or model call)
  login [board ...]    sign in to LinkedIn, XING, StepStone and Indeed in the agent's
                       Chrome once, and check that each session still works
                       (--check: only look, wait for nobody). Run it before a night.

Every day
  start [--no-fetch]   start the services (pipeline, browser, dashboard)
  run dry|live         start tonight's run (dry stops before every Submit)
  run stop             stop the running run now
  schedule HH:MM dry|live | off
                       start a night by itself every day (launchd)
  status               which services run
  open                 open the dashboard
  stop                 stop every service; state is kept

More
  vault ...            portal accounts and passwords (scripts/autopilot.sh vault)
  on-demand install|uninstall|status
                       start the services when Hermes or the dashboard is opened
  acceptance [--live]  a whole night against the built-in mock sites
`;

async function launcher(args: string[]): Promise<number> {
  return macSystem().interactive("bash", [join(ROOT, "scripts", "autopilot.sh"), ...args], { cwd: ROOT });
}

async function login(ctx: Context, args: string[]): Promise<number> {
  const checkOnly = args.includes("--check");
  const named = args.filter((a) => !a.startsWith("--"));
  const unknown = named.filter((a) => !(SITES as readonly string[]).includes(a));
  if (unknown.length > 0) {
    process.stderr.write(`Unknown board: ${unknown.join(", ")} (boards: ${SITES.join(", ")})\n`);
    return 2;
  }
  let sites = named as Site[];
  if (sites.length === 0) {
    try {
      sites = loadBoards(ctx.env["AUTOPILOT_SEARCH"] ?? join(ctx.root, "search.yml")).sites;
    } catch {
      sites = [...SITES];
    }
  }
  if (sites.length === 0) {
    process.stdout.write("search.yml reads no job board (job_boards.sites), so there is nothing to sign in to.\n");
    return 0;
  }
  const profile = ctx.env["AUTOPILOT_BROWSER_PROFILE"] ?? join(ctx.root, "runs", "browser-profile");
  const busy = profileInUse(profile);
  if (busy !== null) {
    process.stderr.write(`The autopilot's Chrome is running (pid ${busy}) and holds the profile. Stop the services first (job-autopilot stop) so no night is interrupted, then run job-autopilot login again.\n`);
    return 1;
  }
  let skip = false;
  const onKey = () => {
    skip = true;
  };
  if (process.stdin.isTTY) process.stdin.on("data", onKey);
  const browser = await openBoardBrowser(profile);
  try {
    const results = await runLogin(
      sites,
      {
        page: browser.page,
        say: (m) => process.stdout.write(`${m}\n`),
        sleep: async (ms) => {
          await new Promise((r) => setTimeout(r, ms));
        },
        now: () => new Date(),
        skipped: () => {
          const was = skip;
          skip = false;
          return was;
        },
        file: ctx.env["AUTOPILOT_BOARD_SESSIONS"] ?? join(ctx.root, "runs", "board-sessions.json"),
      },
      { waitMs: 5 * 60_000, pollMs: 2000, checkOnly },
    );
    return results.every((r) => r.status === "logged-in") ? 0 : 1;
  } finally {
    if (process.stdin.isTTY) {
      process.stdin.off("data", onKey);
      process.stdin.pause();
    }
    await browser.close();
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const system = macSystem();
  const ctx = () => loadContext(ROOT, system, process.env);
  switch (command) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(HELP);
      return 0;
    case "init":
    case "setup": {
      if (!process.stdin.isTTY) {
        process.stderr.write("job-autopilot init asks questions: run it in a terminal.\n");
        return 1;
      }
      const only = stepId(rest[0]);
      try {
        await runInit(ctx(), clackPrompter(), process.env, only);
        return 0;
      } catch (error) {
        if (error instanceof Cancelled) {
          process.stdout.write("\nSetup stopped. What you finished is saved; run `job-autopilot init` to go on.\n");
          return 130;
        }
        throw error;
      }
    }
    case "doctor": {
      const checks = await runChecks(ctx(), { online: !rest.includes("--offline") });
      process.stdout.write(`${formatChecks(checks, Boolean(process.stdout.isTTY))}\n`);
      return checks.some((c) => c.status === "fail") ? 1 : 0;
    }
    case "login":
      return login(ctx(), rest);
    case "start":
      return launcher(["up", ...rest]);
    case "stop":
      return launcher(["down"]);
    case "run": {
      const mode = rest[0];
      if (mode === "stop") return launcher(["stop"]);
      if (mode !== "dry" && mode !== "live") {
        process.stderr.write("job-autopilot run dry|live|stop\n");
        return 2;
      }
      return launcher(["run", mode]);
    }
    case "status":
      return launcher(["status"]);
    case "open":
      return system.interactive("open", [REVIEW_URL]);
    case "schedule":
    case "vault":
    case "on-demand":
    case "acceptance":
    case "acceptance-check":
    case "acceptance-down":
      return launcher([command, ...rest]);
    default:
      process.stderr.write(`Unknown command: ${command}\n\n${HELP}`);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`job-autopilot: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
