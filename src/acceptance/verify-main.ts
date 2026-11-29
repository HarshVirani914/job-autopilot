// Adds a passed acceptance result to the verified list (issue #110, section 7). The maintainers
// run it after the full live run on each agent and model, before a release:
//
//   scripts/otium.sh acceptance verify runs/acceptance-results/<result>.json
//
// The list (verified.json, docs/verified.md) is what `doctor`, `init` and Settings read.

import { parseArgs } from "node:util";

import { readResult } from "./result.ts";
import { appendVerified } from "./verified.ts";
import { errorMessage } from "../util/error.ts";

const { positionals, values } = parseArgs({ allowPositionals: true, options: { file: { type: "string" } } });
const resultPath = positionals[0];
if (resultPath === undefined) {
  process.stderr.write("Usage: acceptance verify <result.json> [--file verified.json]\n");
  process.exit(2);
}
const record = readResult(resultPath);
if (record === null) {
  process.stderr.write(`${resultPath} is not an acceptance result record.\n`);
  process.exit(2);
}
try {
  const entry = appendVerified(values.file ?? "verified.json", record);
  process.stdout.write(`Verified: ${entry.agent}${entry.model ? ` with ${entry.model}` : ""}${entry.effort ? ` (${entry.effort})` : ""} on ${entry.date}, commit ${entry.commit ?? "unknown"}.\n`);
} catch (error) {
  process.stderr.write(`${errorMessage(error)}\n`);
  process.exit(1);
}
