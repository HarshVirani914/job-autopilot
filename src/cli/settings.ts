// `otium settings`: the settings from the terminal: list, get, set, reset and history through the same
// store and checks as the dashboard; env prints the environment-variable settings for scripts/otium.sh;
// import reads the old YAML files and autopilot.env in, export writes them out. Owns the command
// line; the store and the files are src/settings/.

import { resolve } from "node:path";

import type { Context } from "./context.ts";
import { DEFINITIONS, definition, TOPICS, type SettingDef } from "../settings/definitions.ts";
import { importFiles, writeExport } from "../settings/files.ts";
import { legacyFiles } from "../settings/open.ts";
import type { Change, Settings } from "../settings/store.ts";
import { errorMessage } from "../util/error.ts";

const USAGE = `otium settings list [topic] | get KEY | set KEY VALUE... | reset KEY | history [KEY] | env | import [file ...] | export [folder]
  list [topic]         every setting with its value (* marks one you set; the rest are defaults)
  get KEY              one value
  set KEY VALUE...     change one, checked as the dashboard checks it. A list: one word per entry or comma-separated.
                       On or off for a switch; "none" for no limit; JSON for a list of boards
  reset KEY            back to the default
  history [KEY]        the newest changes, who made them and when
  env                  the stored settings that are environment variables, one KEY=VALUE per line (for scripts/otium.sh)
  import [file ...]    read search.yml, pipeline.yml, companies.yml or autopilot.env into the settings (by name; none: the ones next to Otium)
  export [folder]      write the settings as search.yml, pipeline.yml, companies.yml and autopilot.env (default: ./otium-settings)
`;

/** Runs `otium settings ...`; returns the exit code. */
export function runSettings(args: string[], ctx: Context, settings: Settings, out: (line: string) => void, err: (line: string) => void, forget: (secrets: string[]) => void = () => {}): number {
  const [action, ...rest] = args;
  try {
    switch (action) {
      case "list": {
        const topic = rest.join(" ");
        if (topic && !(TOPICS as readonly string[]).some((t) => t.toLowerCase() === topic.toLowerCase())) {
          err(`No topic "${topic}". The topics: ${TOPICS.join(", ")}.\n`);
          return 2;
        }
        const states = settings.list().filter((s) => !topic || s.def.topic.toLowerCase() === topic.toLowerCase());
        for (const name of TOPICS) {
          const own = states.filter((s) => s.def.topic === name);
          if (own.length === 0) continue;
          out(`${name}`);
          for (const s of own) out(`  ${s.isSet ? "*" : " "} ${s.def.key} = ${shown(s.value)}`);
        }
        return 0;
      }
      case "get": {
        const def = mustFind(rest[0]);
        out(JSON.stringify(settings.get(def.key)));
        return 0;
      }
      case "set": {
        const def = mustFind(rest[0]);
        if (rest.length < 2) throw new Error(`${def.key} needs a value.`);
        report(settings.set(def.key, parseValue(def, rest.slice(1)), "cli"), out, forget);
        return 0;
      }
      case "reset": {
        const def = mustFind(rest[0]);
        report(settings.reset(def.key, "cli"), out, forget);
        return 0;
      }
      case "history": {
        const entries = settings.history(rest[0] ? mustFind(rest[0]).key : undefined, 30);
        if (entries.length === 0) out("Nothing has been changed yet.");
        for (const e of entries) out(`${e.at}  ${e.key}: ${shown(e.from)} -> ${shown(e.to)}  (${e.by})`);
        return 0;
      }
      case "env":
        for (const [key, value] of Object.entries(settings.env())) out(`${key}=${value}`);
        return 0;
      case "import": {
        const files = rest.length > 0 ? filesFrom(rest, ctx.root) : legacyFiles(ctx.env, ctx.root);
        const report = importFiles(settings, files, "import");
        out(report.files.length === 0 ? "No file to import." : `Imported ${report.imported.length} settings from ${report.files.join(", ")}.`);
        for (const r of report.refused) err(`Not imported, ${r.key}: ${r.message}\n`);
        for (const i of report.ignored) out(`Not a setting, left out: ${i}`);
        return report.refused.length > 0 ? 1 : 0;
      }
      case "export": {
        const dir = resolve(ctx.root, rest[0] ?? "otium-settings");
        const written = writeExport(settings, dir);
        out(`Wrote ${written.map((p) => p.slice(dir.length + 1)).join(", ")} to ${dir}.`);
        out("No secret is in them: those stay in the Keychain.");
        return 0;
      }
      default:
        err(USAGE);
        return 2;
    }
  } catch (error) {
    err(`${errorMessage(error)}\n`);
    return 1;
  }
}

function mustFind(key: string | undefined): SettingDef {
  const def = key ? definition(key) : undefined;
  if (def) return def;
  const near = key ? DEFINITIONS.filter((d) => d.key.includes(key)).slice(0, 5).map((d) => d.key) : [];
  throw new Error(`${key ? `${key} is no setting.` : "Name a setting."}${near.length ? ` Did you mean: ${near.join(", ")}?` : " `otium settings list` shows them all."}`);
}

function shown(value: unknown): string {
  if (value === null || value === undefined || value === "") return "(none)";
  if (Array.isArray(value)) return value.length === 0 ? "(none)" : value.join(", ");
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function report(changes: Change[], out: (line: string) => void, forget: (secrets: string[]) => void): void {
  if (changes.length === 0) out("Nothing changed.");
  for (const c of changes) {
    out(`${c.key}: ${shown(c.from)} -> ${shown(c.to)}`);
    const bound = definition(c.key)?.secretOf;
    // A key or password saved for the old server must never be sent to the new one.
    if (bound) {
      forget([bound]);
      out(`The ${bound.replace("-", " ")} stored for the old one is forgotten: store the new one with otium secrets set ${bound}.`);
    }
    if (c.restart) out("This takes effect when the services restart: otium stop, then otium start.");
  }
}

/** The value the words on the command line mean for `def`; the store checks it further. */
function parseValue(def: SettingDef, words: string[]): unknown {
  const text = words.join(" ");
  switch (def.kind.type) {
    case "terms":
      return words.flatMap((w) => w.split(",")).map((w) => w.trim()).filter(Boolean);
    case "int":
    case "number":
      return def.kind.nullable && (text === "none" || text === "") ? null : Number(text);
    case "bool":
      if (/^(on|true|yes|1)$/i.test(text)) return true;
      if (/^(off|false|no|0)$/i.test(text)) return false;
      throw new Error(`${def.key} is on or off.`);
    case "json":
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`${def.key} takes JSON, for example '[{"system":"greenhouse","board":"acme"}]'.`);
      }
    case "email":
      return text === "none" ? "" : text;
    default:
      return text === "none" ? "" : text;
  }
}

/** Files named on the command line, by what each is called. */
function filesFrom(names: string[], root: string): Parameters<typeof importFiles>[1] {
  const files: Record<string, string> = {};
  for (const name of names) {
    const base = name.split("/").pop() ?? name;
    const slot = base === "search.yml" ? "search" : base === "pipeline.yml" ? "pipeline" : base === "companies.yml" ? "companies" : base.endsWith(".env") ? "env" : null;
    if (slot === null) throw new Error(`${name}: not one of search.yml, pipeline.yml, companies.yml or an .env file.`);
    files[slot] = resolve(root, name);
  }
  return files;
}
