// Starts the review UI (issue #24). In its own container (the pipeline image) it
// shares the state volume with the pipeline server; the review-ingress container forwards
// the Mac's 127.0.0.1:6090 to it.
//
// AUTOPILOT_STATE_DB sets the state database (default runs/state.db).
// AUTOPILOT_REVIEW_LISTEN sets where it listens, host:port (default 127.0.0.1:6090);
//   port 0 picks a free one. It prints `review UI listening on <url>` once it listens.
// AUTOPILOT_REVIEW_HOSTS lists further host names it answers to, comma-separated (the
//   container's own name, for the ingress forward).
// AUTOPILOT_REVIEW_STATIC sets the built web app (default web/dist next to src/).
// AUTOPILOT_BROWSER_UPSTREAM sets Playwright MCP's origin, for finding a flagged job's
//   tab; without it Resolve cannot check the tab.
// AUTOPILOT_NOVNC_URL is the noVNC page on the Mac (default http://127.0.0.1:6080/vnc.html).
// AUTOPILOT_PROOF is where flag screenshots are saved (default runs/proof).
// AUTOPILOT_NOW fixes the clock to an ISO timestamp, for tests and replays.

import type { AddressInfo } from "node:net";

import { clockFromEnv } from "../discovery/adapters.ts";
import { RunStore } from "../pipeline/store.ts";
import { defaultChatLinks } from "./notify.ts";
import { createReviewServer } from "./server.ts";
import { PlaywrightTabs } from "./tabs.ts";

const env = process.env;
const store = new RunStore(env["AUTOPILOT_STATE_DB"] ?? "runs/state.db", clockFromEnv(env));
const upstream = env["AUTOPILOT_BROWSER_UPSTREAM"];
const tabs = upstream ? new PlaywrightTabs(upstream) : null;
const listen = env["AUTOPILOT_REVIEW_LISTEN"] ?? "127.0.0.1:6090";
const m = /^(.*):(\d+)$/.exec(listen);
if (!m) throw new Error(`AUTOPILOT_REVIEW_LISTEN is not host:port: ${listen}`);
const host = (m[1] as string).replace(/^\[(.*)\]$/, "$1");

const server = createReviewServer({
  store,
  tabs,
  novncUrl: env["AUTOPILOT_NOVNC_URL"] ?? defaultChatLinks.novnc,
  proofDir: env["AUTOPILOT_PROOF"] ?? "runs/proof",
  staticDir: env["AUTOPILOT_REVIEW_STATIC"] ?? new URL("../../web/dist", import.meta.url).pathname,
  hosts: (env["AUTOPILOT_REVIEW_HOSTS"] ?? "").split(",").map((h) => h.trim()).filter(Boolean),
});
await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(Number(m[2]), host, () => resolve());
});
const address = server.address() as AddressInfo;
process.stdout.write(`review UI listening on http://${host.includes(":") ? `[${host}]` : host}:${address.port}/\n`);

const shutdown = async (): Promise<void> => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await tabs?.close();
  store.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
