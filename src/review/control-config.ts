// What the dashboard's settings routes share: the settings store and the environment they read.

import type { System } from "../cli/system.ts";
import type { Settings } from "../settings/store.ts";

export interface ControlConfig {
  /** Every setting the dashboard shows and saves. */
  settings: Settings;
  /** The process environment, for what is not a setting. */
  env: Record<string, string | undefined>;
  /** The Keychain and the network for the model and mailbox checks; the real Mac unless a test passes one. */
  system?: System;
}

export function defined(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== ""));
}

/** The environment the services would run with: the process environment, under every setting that was saved. */
export function settingsEnv(cfg: ControlConfig): Record<string, string> {
  return { ...defined(cfg.env), ...cfg.settings.env() };
}
