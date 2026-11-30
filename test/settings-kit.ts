// Settings for tests: a store in memory, seeded from YAML text or an autopilot.env body through the
// same import a first start makes, so a test says what it needs in the old file formats.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { importFiles } from "../src/settings/files.ts";
import { Settings } from "../src/settings/store.ts";

export interface Seed {
  search?: string;
  pipeline?: string;
  companies?: string;
  /** The body of an autopilot.env. */
  env?: string;
}

/** Settings in memory with `seed` imported; throws when a value of the seed is refused. */
export function seeded(seed: Seed = {}): Settings {
  const settings = Settings.memory();
  const dir = mkdtempSync(join(tmpdir(), "otium-seed-"));
  const files: Record<string, string> = {};
  for (const [slot, name] of [["search", "search.yml"], ["pipeline", "pipeline.yml"], ["companies", "companies.yml"], ["env", "autopilot.env"]] as const) {
    const text = seed[slot];
    if (text === undefined) continue;
    files[slot] = join(dir, name);
    writeFileSync(files[slot], text);
  }
  const report = importFiles(settings, files, "test");
  if (report.refused.length > 0) throw new Error(`seed refused: ${report.refused.map((r) => `${r.key}: ${r.message}`).join("; ")}`);
  return settings;
}
