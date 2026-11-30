// Where the CLI finds things: the repository, autopilot.env merged under the environment
// (the environment wins, as in scripts/otium.sh), and the user data paths.

import { join } from "node:path";

import { dataPaths, type DataPaths } from "../config/data-dir.ts";
import { EnvFile, expandHome } from "./envfile.ts";
import { openSettings } from "../settings/open.ts";
import type { Settings } from "../settings/store.ts";
import type { System } from "./system.ts";

export interface Context {
  root: string;
  system: System;
  envFile: EnvFile;
  /** The settings in force: autopilot.env, then the process environment over it. */
  env: Record<string, string | undefined>;
  paths: DataPaths;
}

/** Reads autopilot.env under the process environment (the environment wins) and resolves the user data paths. */
export function loadContext(root: string, system: System, processEnv: Record<string, string | undefined>): Context {
  const envFile = new EnvFile(join(root, "autopilot.env"));
  return resolve(root, system, envFile, processEnv);
}

/** Re-reads the settings after the wizard changed autopilot.env. */
export function refresh(ctx: Context, processEnv: Record<string, string | undefined>): Context {
  return resolve(ctx.root, ctx.system, ctx.envFile, processEnv);
}

function resolve(root: string, system: System, envFile: EnvFile, processEnv: Record<string, string | undefined>): Context {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(envFile.values())) env[k] = expandHome(v, system.home);
  for (const [k, v] of Object.entries(processEnv)) if (v) env[k] = v;
  const paths = dataPaths(env);
  const abs = (p: string) => (p.startsWith("/") ? p : join(root, p));
  return {
    root,
    system,
    envFile,
    env,
    paths: {
      dataDir: abs(paths.dataDir),
      profilePath: abs(paths.profilePath),
      answersPath: abs(paths.answersPath),
      documentsConfigPath: abs(paths.documentsConfigPath),
      documentsDir: abs(paths.documentsDir),
      pipelinePath: abs(paths.pipelinePath),
    },
  };
}

export type MailProviderName = "imap" | "mailflare" | "none";

/** The mailbox the launcher would pick (docs/setup/mail.md). */
export function mailProvider(env: Record<string, string | undefined>): MailProviderName {
  const chosen = env["AUTOPILOT_MAIL"]?.trim().toLowerCase();
  if (chosen === "imap" || chosen === "mailflare" || chosen === "none") return chosen;
  return env["AUTOPILOT_IMAP_HOST"] ? "imap" : env["MAILFLARE_MCP_URL"] ? "mailflare" : "none";
}

/** The settings of the user data directory, imported on first use; null when the directory does not exist yet (nothing is created). */
export function settingsOf(ctx: Context): Settings | null {
  return ctx.system.exists(ctx.paths.dataDir) ? openSettings(ctx.env, ctx.root) : null;
}
