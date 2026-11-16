// Starts the mock application site: `npm run mock-site`. MOCK_SITE_PORT (default 4319)
// and MOCK_SITE_HOST (default 127.0.0.1; 0.0.0.0 inside Docker) set where it listens.

import { FLOWS, startMockSite } from "./server.ts";

const port = Number(process.env["MOCK_SITE_PORT"] ?? 4319);
const host = process.env["MOCK_SITE_HOST"] ?? "127.0.0.1";
const site = await startMockSite({ port, host });

console.log(`Mock application site on ${site.url}`);
for (const flow of FLOWS) console.log(`  ${flow.flow.padEnd(10)} ${site.url}${flow.path}`);
console.log(`  mailbox    ${site.url}/mailbox`);
console.log(`  inspect    ${site.url}/__mock/submissions`);

const stop = (): void => {
  void site.close().then(() => process.exit(0));
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
