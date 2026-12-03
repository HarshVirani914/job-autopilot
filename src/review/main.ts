// Starts the dashboard's server: a process of its own next to the service (scripts/otium.sh up).
// This file only reads the settings and wires the parts together; the server and the core's
// commands live in their own modules. It works no run.
// Settings: see docs/reference.md.

import type { AddressInfo } from "node:net";

import { dataPaths } from "../config/data-dir.ts";
import { openCore } from "../core/core.ts";
import { clockFromEnv } from "../discovery/adapters.ts";
import { fillEnv, openSettings } from "../settings/open.ts";
import { createReviewServer } from "./server.ts";
import { keychainVaultKey } from "./vault-view.ts";

const env = process.env;
const now = clockFromEnv(env);
const data = dataPaths(env);
const settings = openSettings(env);
fillEnv(settings, env);
const listen = env["AUTOPILOT_REVIEW_LISTEN"] ?? "127.0.0.1:6090";
const m = /^(.*):(\d+)$/.exec(listen);
if (!m) throw new Error(`AUTOPILOT_REVIEW_LISTEN is not host:port: ${listen}`);
const host = (m[1] as string).replace(/^\[(.*)\]$/, "$1");
// The dashboard calls no agent tool, so it never needs the token the service serves them with.
const token = env["AUTOPILOT_PIPELINE_TOKEN"] ?? "";
delete env["AUTOPILOT_PIPELINE_TOKEN"];

const core = openCore(data.dataDir, now, {
  stateDb: env["AUTOPILOT_STATE_DB"] ?? "runs/state.db",
  env: { ...env, AUTOPILOT_PIPELINE_TOKEN: token },
  boardSessions: env["AUTOPILOT_BOARD_SESSIONS"],
});
const server = createReviewServer({
  core,
  staticDir: env["AUTOPILOT_REVIEW_STATIC"] ?? new URL("../../web/dist", import.meta.url).pathname,
  control: { settings, env },
  hosts: (env["AUTOPILOT_REVIEW_HOSTS"] ?? "").split(",").map((h) => h.trim()).filter(Boolean),
  // The vault key is read from the Keychain each time the user opens the Vault page, or given directly (tests); never kept.
  vault: {
    path: env["AUTOPILOT_VAULT"] ?? "runs/vault.age",
    key: () => env["AUTOPILOT_VAULT_KEY"] || (env["AUTOPILOT_VAULT_KEYCHAIN"] === "1" ? keychainVaultKey() : null),
  },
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
  core.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
