// `otium settings`: env prints the stored environment-variable settings for scripts/otium.sh, import
// reads the old YAML files and autopilot.env in, export writes them out. Owns the command line; the
// store and the files are src/settings/.

import { resolve } from "node:path";

import type { Context } from "./context.ts";
import { importFiles, writeExport } from "../settings/files.ts";
import { legacyFiles } from "../settings/open.ts";
import type { Settings } from "../settings/store.ts";
import { errorMessage } from "../util/error.ts";

const USAGE = `otium settings env | import [file ...] | export [folder]
  env                  the stored settings that are environment variables, one KEY=VALUE per line (for scripts/otium.sh)
  import [file ...]    read search.yml, pipeline.yml, companies.yml or autopilot.env into the settings (by name; none: the ones next to Otium)
  export [folder]      write the settings as search.yml, pipeline.yml, companies.yml and autopilot.env (default: ./otium-settings)
`;

/** Runs `otium settings ...`; returns the exit code. */
export function runSettings(args: string[], ctx: Context, settings: Settings, out: (line: string) => void, err: (line: string) => void): number {
  const [action, ...rest] = args;
  try {
    switch (action) {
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
