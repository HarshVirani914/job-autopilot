// Preflight check: the pipeline token, without which no agent can call the pipeline, exists.
// Reads it only where the environment hands it over; in the Keychain it only asks whether the
// item is there, never for its value.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { SERVICES } from "../../cli/system.ts";
import { MIN_TOKEN_LENGTH } from "../../config/pipeline-token.ts";
import type { Check, CheckContext } from "./check.ts";

export const pipelineToken: Check = {
  name: "pipeline token",
  required: true,
  fix: "Run `otium start`, which makes the pipeline token and stores it in the Keychain.",
  run({ env }) {
    if (!stored(env)) throw new Error("No pipeline token is stored.");
  },
};

function stored(env: CheckContext["env"]): boolean {
  const given = env["AUTOPILOT_PIPELINE_TOKEN"];
  if (given) return given.length >= MIN_TOKEN_LENGTH;
  const file = env["AUTOPILOT_PIPELINE_TOKEN_FILE"];
  if (file) {
    try {
      return readFileSync(file, "utf8").trim().length >= MIN_TOKEN_LENGTH;
    } catch {
      return false;
    }
  }
  return spawnSync("security", ["find-generic-password", "-a", process.env["USER"] ?? "", "-s", SERVICES.pipelineToken], { stdio: "ignore" }).status === 0;
}
