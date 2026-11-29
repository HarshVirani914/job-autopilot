// Requests to the local servers (the pipeline over HTTP, its model proxy and browser
// proxy) come from Hermes and the pipeline's own processes, never from a web page. All of
// them listen on 127.0.0.1 on the Mac, where any page open in any browser can send a
// request to them: a cross-site POST, or DNS rebinding that makes an attacker's host name
// point at 127.0.0.1. So a request is refused when it carries an Origin header or a
// Sec-Fetch-Site other than "none" (browsers add those to page requests; Hermes and
// Node's fetch do not), or when its Host header is not the server's own address.

//
// With the on-demand start (#105) launchd holds the usual ports and relays each
// connection to the server on another port, so the Host header names the launchd port:
// AUTOPILOT_FRONT_PORTS maps a bound port to the port it is reached on ("18930:8930,…"),
// and that port is the server's own address too. A request that passes marks the stack
// as in use (activity.ts).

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
