// Starts the mock application site: `npm run mock-site`. Where it listens and which postings
// it lists are settings: see docs/reference.md.

import { SCENARIO_RUN_KEYS } from "../acceptance/scenario.ts";
import { FLOWS, startMockSite } from "./server.ts";

const port = Number(process.env["MOCK_SITE_PORT"] ?? 4319);
const host = process.env["MOCK_SITE_HOST"] ?? "127.0.0.1";
const site = await startMockSite({
  port,
  host,
  listUnlisted: process.env["MOCK_SITE_LIST_UNLISTED"] === "1",
  localLinks: process.env["MOCK_SITE_LOCAL_LINKS"] === "1",
  ...(process.env["MOCK_SITE_ONLY"] === "scenario" ? { only: new Set(SCENARIO_RUN_KEYS) } : {}),
});

console.log(`Mock application site on ${site.url}`);
for (const flow of FLOWS) console.log(`  ${flow.flow.padEnd(10)} ${site.url}${flow.path}`);
console.log(`  mailbox    ${site.url}/mailbox`);
console.log(`  inspect    ${site.url}/__mock/submissions`);
console.log(`  discovery  ${site.url}/api/greenhouse/v1, ${site.url}/api/workday, ${site.url}/api/personio/{board}`);

const stop = (): void => {
  void site.close().then(() => process.exit(0));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
