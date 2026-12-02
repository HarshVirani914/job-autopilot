// Preflight: the checks a run passes before it tailors anything. Owns the list of checks,
// running them into one checklist and wording the refusal; each check is a file of its own.

import { z } from "zod";

import { dataPaths } from "../../config/data-dir.ts";
import { Settings } from "../../settings/store.ts";
import { errorMessage } from "../../util/error.ts";
import type { Check, CheckContext } from "./check.ts";
import { curatedDocuments } from "./curated-documents.ts";
import { documentsConfig } from "./documents-config.ts";
import { model } from "./model.ts";
import { pipelineToken } from "./pipeline-token.ts";
import { portal } from "./portals.ts";
import { portalSites } from "../portal-searches.ts";
import { profile } from "./profile.ts";
import { tracker } from "./tracker.ts";

const REQUIRED: readonly Check[] = [documentsConfig, curatedDocuments, profile, tracker, model, pipelineToken];

export const preflightShape = z.strictObject({
  /** True when every required check passed, so a run may start. */
  ok: z.boolean(),
  checks: z.array(z.strictObject({ name: z.string(), required: z.boolean(), ok: z.boolean(), detail: z.string().nullable(), fix: z.string().nullable() })),
  /** The portals a run started now would not read. */
  leftOut: z.array(z.string()),
});
export type Preflight = z.infer<typeof preflightShape>;

export interface PreflightPlaces {
  dataDir: string;
  env: Record<string, string | undefined>;
  sessionsPath: string;
}

/** The environment as a run sees it: the stored settings, and over them whatever the process sets. */
export function environmentOf(places: PreflightPlaces, settings: Settings): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...settings.env() };
  for (const [key, value] of Object.entries(places.env)) if (value) env[key] = value;
  return env;
}

function runCheck(check: Check, context: CheckContext): Preflight["checks"][number] {
  const { name, required } = check;
  try {
    check.run(context);
    return { name, required, ok: true, detail: null, fix: null };
  } catch (error) {
    return { name, required, ok: false, detail: errorMessage(error), fix: check.fix };
  }
}

/** Runs every check over a user data directory; a check that fails is reported, never thrown. */
export function runPreflight(places: PreflightPlaces, now: Date): Preflight {
  const settings = Settings.open(places.dataDir);
  try {
    const env = environmentOf(places, settings);
    const context: CheckContext = {
      paths: dataPaths({ ...env, AUTOPILOT_DATA: places.dataDir, AUTOPILOT_RESUMES: "" }),
      env,
      sessionsPath: places.sessionsPath,
      now,
    };
    const sites = portalSites(settings);
    const required = REQUIRED.map((c) => runCheck(c, context));
    const portals = sites.map((site) => ({ site, result: runCheck(portal(site), context) }));
    return {
      ok: required.every((c) => c.ok),
      checks: [...required, ...portals.map((p) => p.result)],
      leftOut: portals.filter((p) => !p.result.ok).map((p) => p.site),
    };
  } finally {
    settings.close();
  }
}

/** Why a run was not started: every failed required check with what to do about it. */
export function refusalOf(report: Preflight): string {
  const failed = report.checks.filter((c) => c.required && !c.ok);
  return ["Preflight failed, so no run was started.", ...failed.map((c) => `- ${c.name}: ${c.detail} Fix: ${c.fix}`)].join("\n");
}
