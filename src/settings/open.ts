// How a process gets its settings: opens the store in the user data directory, imports the YAML
// files and autopilot.env the first time they are seen, and lets the stored environment-variable
// settings fill in what the environment leaves unset. Owns that start-up; the store is store.ts.

import { resolve } from "node:path";

import { dataPaths } from "../config/data-dir.ts";
import { firstStart, type ImportFiles } from "./files.ts";
import { Settings } from "./store.ts";

/** Where the first start looks for the files the settings used to live in; relative paths are read from `root`. */
export function legacyFiles(env: Record<string, string | undefined>, root: string): ImportFiles {
  return {
    search: resolve(root, env["AUTOPILOT_SEARCH"] || "search.yml"),
    pipeline: resolve(root, dataPaths(env).pipelinePath),
    companies: resolve(root, env["AUTOPILOT_COMPANIES"] || "companies.yml"),
    env: resolve(root, env["AUTOPILOT_ENV_FILE"] || "autopilot.env"),
  };
}

/**
 * The settings of the user data directory `env` names (relative to `root`), after the first-start
 * import. Throws a SettingsError when the database cannot be opened or a YAML file cannot be read.
 */
export function openSettings(env: Record<string, string | undefined>, root: string = process.cwd()): Settings {
  const settings = Settings.open(resolve(root, dataPaths(env).dataDir));
  firstStart(settings, legacyFiles(env, root));
  return settings;
}

/** Gives `env` the stored environment-variable settings it has no value for: a variable set outside still wins. */
export function fillEnv(settings: Settings, env: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(settings.env())) if (!env[key]) env[key] = value;
}
