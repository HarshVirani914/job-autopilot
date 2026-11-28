// The CV commands, run from the repository root against the user data directory
// (AUTOPILOT_DATA, default user/; see src/config/data-dir.ts):
//
//   node src/cv/main.ts tracker list [--status Rejected] [--all]
//   node src/cv/main.ts tracker add --company "X" --role "Y" --folder applications/X_Y [--url U] [--status Drafting] [--verdict apply] [--channel manual|autopilot]
//   node src/cv/main.ts tracker set <query> <Status>      query = folder name or part of "company role"
//   node src/cv/main.ts tracker note <query> "text"
//   node src/cv/main.ts tracker archive <query>           move the folder to applications/_archive/, keep the row
//   node src/cv/main.ts tracker clean [--status Rejected,Withdrawn] [--delete] [--yes]
//        default: a dry run listing what would be archived; --yes does it;
//        --delete removes rows and folders permanently instead of archiving.
//   node src/cv/main.ts provisional list [--app {Company}_{Role}]
//   node src/cv/main.ts provisional approve <id> [--en "edited text"] [--de "edited text"]
//   node src/cv/main.ts provisional reject <id>
//
// Tailoring one application ({app} = applications/{Company}_{Role}, relative to the data
// directory), in this order:
//   node src/cv/main.ts fit {app}                  hard filters and must-haves -> fit.md, a proposed verdict
//   node src/cv/main.ts select {app}               rule-based selection -> cv.content.yml, cover-letter.content.yml, decisions.md
//   node src/cv/main.ts check-truth {app} [--json] fails on anything the fact base does not back
//   node src/cv/main.ts build {app}                cv.html/pdf and cover-letter.html/pdf (Chromium)
//   node src/cv/main.ts ats-check {app}            the PDFs read back in order (needs poppler)
//
// A command prints what it did and exits 0, or prints "✗ <reason>" to stderr and exits 1.

import { join, resolve } from "node:path";

import { dataPaths } from "../config/data-dir.ts";
import { atsCheckCommand, buildCommand } from "./build.ts";
import { checkTruthCommand } from "./check-truth.ts";
import { CvData } from "./data.ts";
import { fitCommand } from "./fit.ts";
import { loadProvisional, promote, reject } from "./provisional.ts";
import { selectCommand } from "./select.ts";
import {
  archiveApplications, CHANNELS, deleteApplications, oneEntry, readTracker, TRACKER_STATUSES,
  trackerYml, upsertEntry, writeTracker, type Channel, type TrackerEntry, type TrackerStatus,
} from "./tracker.ts";

type Flags = Record<string, string | true>;

export function parseArgs(args: string[]): { flags: Flags; pos: string[] } {
  const flags: Flags = {};
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a.startsWith("--")) {
      const next = args[i + 1];
      flags[a.slice(2)] = next !== undefined && !next.startsWith("--") ? (i++, next) : true;
    } else pos.push(a);
  }
  return { flags, pos };
}

const flag = (flags: Flags, name: string): string | undefined => (typeof flags[name] === "string" ? (flags[name] as string) : undefined);

function table(entries: TrackerEntry[]): string {
  if (!entries.length) return "(none)";
  return entries
    .map((e) => `${e.status.padEnd(12)} ${e.date_added}  ${e.company} — ${e.role}${e.channel === "autopilot" ? "  [autopilot]" : ""}${e.archived ? "  [archived]" : ""}\n${" ".repeat(13)}${e.folder}`)
    .join("\n");
}

/** Runs one tracker command against the data directory and returns what it prints. */
export function tracker(dataDir: string, args: string[]): string {
  const [cmd, ...rest] = args;
  const { flags, pos } = parseArgs(rest);
  const entries = readTracker(trackerYml(dataDir));
  const out: string[] = [];
  const report = (done: string[], errors: { folder: string; message: string }[], verb: string): void => {
    for (const f of done) out.push(`✓ ${verb} ${f}`);
    if (errors.length) throw new Error(errors.map((e) => `${e.folder}: ${e.message}`).join("\n"));
  };
  switch (cmd) {
    case "list": {
      let rows = flags["all"] ? entries : entries.filter((e) => !e.archived);
      const status = flag(flags, "status");
      if (status) rows = rows.filter((e) => status.split(",").includes(e.status));
      return table(rows);
    }
    case "add": {
      const company = flag(flags, "company");
      const role = flag(flags, "role");
      if (!company || !role) throw new Error("add needs --company and --role");
      writeTracker(dataDir, upsertEntry(entries, {
        company,
        role,
        folder: flag(flags, "folder"),
        source_url: flag(flags, "url"),
        status: (flag(flags, "status") ?? "Drafting") as TrackerStatus,
        verdict: flag(flags, "verdict"),
        channel: flag(flags, "channel") as Channel | undefined,
      }));
      return `✓ ${company} — ${role}`;
    }
    case "set": {
      const [query, status] = pos;
      if (!query || !status) throw new Error(`usage: set <query> <${TRACKER_STATUSES.join("|")}>`);
      const e = oneEntry(entries, query);
      writeTracker(dataDir, upsertEntry(entries, { company: e.company, role: e.role, status: status as TrackerStatus }));
      return `✓ ${e.company} — ${e.role}: ${e.status} → ${status}`;
    }
    case "note": {
      const [query, text] = pos;
      if (!query) throw new Error("usage: note <query> <text>");
      const e = oneEntry(entries, query);
      writeTracker(dataDir, upsertEntry(entries, { company: e.company, role: e.role, notes: text ?? "" }));
      return `✓ note saved for ${e.company}`;
    }
    case "archive": {
      const e = oneEntry(entries, pos[0] ?? "");
      const r = archiveApplications(entries, [e], dataDir);
      writeTracker(dataDir, r.entries);
      report(r.moved, r.errors, "archived");
      return out.join("\n");
    }
    case "clean": {
      const statuses = (flag(flags, "status") ?? "Rejected").split(",");
      const targets = entries.filter((e) => statuses.includes(e.status) && !(e.archived && !flags["delete"]));
      if (!targets.length) return `nothing to clean (status: ${statuses.join(", ")})`;
      out.push(`${flags["delete"] ? "DELETE permanently" : "Archive"} ${targets.length} application(s):`, table(targets));
      if (!flags["yes"]) return [...out, "", "Dry run. Add --yes to do it."].join("\n");
      if (flags["delete"]) {
        const r = deleteApplications(entries, targets, dataDir);
        writeTracker(dataDir, r.entries);
        report(r.removed, r.errors, "deleted");
      } else {
        const r = archiveApplications(entries, targets, dataDir);
        writeTracker(dataDir, r.entries);
        report(r.moved, r.errors, "archived");
      }
      return out.join("\n");
    }
    default:
      return `usage: node src/cv/main.ts tracker <list|add|set|note|archive|clean> …  (see src/cv/main.ts)
statuses: ${TRACKER_STATUSES.join(", ")}
channels: ${CHANNELS.join(", ")}`;
  }
}

/** Lists, approves (with optional --en / --de edits) or rejects provisional library items. */
export function provisional(dataDir: string, args: string[]): string {
  const [cmd, ...rest] = args;
  const { flags, pos } = parseArgs(rest);
  const libraryDir = join(dataDir, "library");
  switch (cmd) {
    case "list": {
      const app = flag(flags, "app");
      const items = loadProvisional(libraryDir).filter((i) => !app || i.for_app === app);
      if (!items.length) return "(none)";
      return items
        .map((i) => [
          `${i.critical ? "CRITICAL " : ""}${i.id}  [${i.kind}${i.story ? `, ${i.story}` : ""}]  for ${i.for_app}`,
          ...(i.en ? [`  EN: ${i.en.trim()}`] : []),
          ...(i.de ? [`  DE: ${i.de.trim()}`] : []),
          `  sources: ${(i.sources ?? []).join(", ") || "none"}`,
        ].join("\n"))
        .join("\n");
    }
    case "approve": {
      if (!pos[0]) throw new Error('usage: approve <id> [--en "..."] [--de "..."]');
      return `✓ ${pos[0]} approved → ${promote(libraryDir, pos[0], { en: flag(flags, "en"), de: flag(flags, "de") })}`;
    }
    case "reject": {
      if (!pos[0]) throw new Error("usage: reject <id>");
      reject(libraryDir, pos[0]);
      return `✓ ${pos[0]} rejected`;
    }
    default:
      return "usage: node src/cv/main.ts provisional <list [--app X]|approve <id> [--en ..] [--de ..]|reject <id>>";
  }
}

type Outcome = { ok: boolean; out: string };
type Command = (dataDir: string, args: string[]) => Outcome | Promise<Outcome>;

/** The application folder a command names: relative to the data directory, or absolute. */
function application(dataDir: string, args: string[]): { appDir: string; app: string; data: CvData } {
  const arg = args.find((a) => !a.startsWith("--"));
  if (!arg) throw new Error("name the application folder, for example applications/Acme_AIIntern");
  return { appDir: resolve(dataDir, arg), app: arg, data: new CvData(dataDir) };
}

const passed = (out: string): Outcome => ({ ok: true, out });

const COMMANDS: Record<string, Command> = {
  tracker: (dataDir, args) => passed(tracker(dataDir, args)),
  provisional: (dataDir, args) => passed(provisional(dataDir, args)),
  fit: (dataDir, args) => {
    const { data, appDir, app } = application(dataDir, args);
    return passed(fitCommand(data, appDir, app));
  },
  select: (dataDir, args) => {
    const { data, appDir } = application(dataDir, args);
    return passed(selectCommand(data, appDir));
  },
  "check-truth": (dataDir, args) => {
    const { data, appDir } = application(dataDir, args);
    return checkTruthCommand(data, appDir, args.includes("--json"));
  },
  build: async (dataDir, args) => {
    const { data, appDir, app } = application(dataDir, args);
    return passed(await buildCommand(data, appDir, app));
  },
  "ats-check": (dataDir, args) => {
    const { data, appDir } = application(dataDir, args);
    return atsCheckCommand(data, appDir);
  },
};

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  const run = command ? COMMANDS[command] : undefined;
  if (!run) {
    console.log(`usage: node src/cv/main.ts <${Object.keys(COMMANDS).join("|")}> …`);
    process.exit(command ? 1 : 0);
  }
  try {
    const { ok, out } = await run(dataPaths(process.env).dataDir, args);
    if (ok) console.log(out);
    else {
      // check-truth --json prints its report on stdout either way, for the pipeline.
      (args.includes("--json") ? console.log : console.error)(out);
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(`✗ ${(err as Error).message}`);
    process.exitCode = 1;
  }
}
