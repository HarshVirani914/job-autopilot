// The generic side of the dashboard's Settings: every setting grouped by topic with its kind, value
// and default; a dry run of a change that says what it would change and what it would refuse; the
// save; and the change history. Owns the shapes the page draws from; the settings are src/settings/.

import { DEFINITIONS, definition, TOPICS, type Kind } from "../settings/definitions.ts";
import { SettingsError, type Change } from "../settings/store.ts";
import type { ControlConfig } from "./control-config.ts";
import { ReviewError } from "./morning.ts";

export interface SettingItem {
  key: string;
  label: string;
  help: string;
  kind: Kind;
  value: unknown;
  default: unknown;
  /** Set by the user (or imported) rather than defaulted. */
  isSet: boolean;
  /** A change only reaches what is running after the stack restarts. */
  restart: boolean;
  updatedAt: string | null;
}

export interface SettingsOverview {
  topics: { name: string; settings: SettingItem[] }[];
}

/** Every setting with its value, default and kind, grouped by topic in the order the page shows them. */
export function settingsOverview(cfg: ControlConfig): SettingsOverview {
  const states = cfg.settings.list();
  return {
    topics: TOPICS.map((name) => ({
      name,
      settings: states
        .filter((s) => s.def.topic === name && !s.def.cliOnly)
        .map((s) => ({ key: s.def.key, label: s.def.label, help: s.def.help, kind: s.def.kind, value: s.value, default: s.def.default, isSet: s.isSet, restart: s.def.restart === true, updatedAt: s.updatedAt })),
    })),
  };
}

function edit(body: Record<string, unknown>): { set: Record<string, unknown>; reset: string[] } {
  const set = body["set"] ?? {};
  const reset = body["reset"] ?? [];
  if (typeof set !== "object" || set === null || Array.isArray(set)) throw new ReviewError(400, "set is an object of setting keys and values.");
  if (!Array.isArray(reset) || reset.some((k) => typeof k !== "string")) throw new ReviewError(400, "reset is a list of setting keys.");
  // What names a program to run is the terminal's to change; what a stored secret is bound to is saved by the
  // Model and Mailbox pages, which forget the secret when the server changes.
  for (const key of [...Object.keys(set), ...(reset as string[])]) {
    const def = definition(key);
    if (def?.cliOnly) throw new ReviewError(400, `${key} is changed from the terminal only (otium settings set).`);
    if (def?.secretOf) throw new ReviewError(400, `${key} is saved on the Model or Mailbox page, which also drops the key stored for the old server.`);
  }
  return { set: set as Record<string, unknown>, reset: reset as string[] };
}

/** What a save would change, or why it would be refused; saves nothing. */
export function previewSettings(cfg: ControlConfig, body: Record<string, unknown>): { changes: Change[]; problems: { key: string; message: string }[]; restart: boolean } {
  try {
    const changes = cfg.settings.plan(edit(body));
    return { changes, problems: [], restart: changes.some((c) => c.restart) };
  } catch (error) {
    if (error instanceof SettingsError) return { changes: [], problems: error.problems, restart: false };
    throw error;
  }
}

/** Saves the change as the dashboard; a refused change saves nothing and answers 400 naming each problem. */
export function applySettings(cfg: ControlConfig, body: Record<string, unknown>): { changes: Change[]; restart: boolean } {
  try {
    const changes = cfg.settings.apply(edit(body), "dashboard");
    return { changes, restart: changes.some((c) => c.restart) };
  } catch (error) {
    if (error instanceof SettingsError) throw new ReviewError(400, error.message);
    throw error;
  }
}

/** The newest changes first, of one setting or of all. */
export function settingsHistory(cfg: ControlConfig, key: string | null): { entries: { id: number; key: string; label: string; from: unknown; to: unknown; at: string; by: string }[] } {
  const labels = new Map(DEFINITIONS.map((d) => [d.key, d.label]));
  return { entries: cfg.settings.history(key ?? undefined, 100).map((h) => ({ ...h, label: labels.get(h.key) ?? h.key })) };
}
