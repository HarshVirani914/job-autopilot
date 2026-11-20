// Requests to the local servers (the pipeline over HTTP, its LISA proxy and browser
// proxy) come from Hermes and the pipeline's own processes, never from a web page. All of
// them listen on 127.0.0.1 on the Mac, where any page open in any browser can send a
// request to them: a cross-site POST, or DNS rebinding that makes an attacker's host name
// point at 127.0.0.1. So a request is refused when it carries an Origin header or a
// Sec-Fetch-Site other than "none" (browsers add those to page requests; Hermes and
// Node's fetch do not), or when its Host header is not the server's own address.

import type { IncomingMessage } from "node:http";

/** Why the request must be refused, or null. `port` is the port the server is bound to. */
export function pageRequestRefusal(req: IncomingMessage, listenHost: string, port: number): string | null {
  if (req.headers.origin !== undefined) return "Requests from web pages are refused.";
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site !== "none") return "Requests from web pages are refused.";
  const bracketed = listenHost.includes(":") ? `[${listenHost}]` : listenHost;
  const allowed = new Set([`${bracketed}:${port}`, `127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  if (!allowed.has((req.headers.host ?? "").toLowerCase())) return "Unknown host.";
  return null;
}
