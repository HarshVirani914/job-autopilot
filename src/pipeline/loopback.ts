// Refuses requests to the local servers that came from a web page instead of Hermes or the
// pipeline's own processes. The servers listen on 127.0.0.1, where any open page can reach
// them by a cross-site POST or by DNS rebinding. A request is refused when it carries an
// Origin header or a Sec-Fetch-Site other than "none" (browsers add those; Hermes and Node's
// fetch do not), or when its Host header is not the server's own address. A request that
// passes marks the stack as in use (activity.ts).
// Under the on-demand start launchd relays from other ports, so those count as the server's
// own address too. Settings: see docs/reference.md.

import type { IncomingMessage } from "node:http";

import { touchActivity } from "./activity.ts";

/** Why the request must be refused, or null. `port` is the port the server is bound to. */
export function pageRequestRefusal(req: IncomingMessage, listenHost: string, port: number): string | null {
  if (req.headers.origin !== undefined) return "Requests from web pages are refused.";
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site !== "none") return "Requests from web pages are refused.";
  const bracketed = listenHost.includes(":") ? `[${listenHost}]` : listenHost;
  const ports = [port, ...frontPorts(port)];
  const allowed = new Set(ports.flatMap((p) => [`${bracketed}:${p}`, `127.0.0.1:${p}`, `localhost:${p}`, `[::1]:${p}`]));
  if (!allowed.has((req.headers.host ?? "").toLowerCase())) return "Unknown host.";
  touchActivity();
  return null;
}

/** The ports AUTOPILOT_FRONT_PORTS says the server bound to `port` is reached on. */
function frontPorts(port: number, env: Record<string, string | undefined> = process.env): number[] {
  return (env["AUTOPILOT_FRONT_PORTS"] ?? "")
    .split(",")
    .map((pair) => pair.trim().split(":").map(Number))
    .filter((pair) => pair.length === 2 && pair[0] === port && Number.isInteger(pair[1]))
    .map((pair) => pair[1] as number);
}