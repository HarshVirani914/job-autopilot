// Starts the review UI as its own process (src/review/main.ts) and drives its JSON API
// the way its web app does: same origin, JSON bodies.

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

const REVIEW_ENTRY = new URL("../src/review/main.ts", import.meta.url).pathname;
const STATIC = new URL("./fixtures/review-web/", import.meta.url).pathname;

export interface ReviewClient {
  url: string;
  /** The review process's stdout and stderr so far. */
  log(): string;
  get(path: string): Promise<{ status: number; data: Record<string, unknown> }>;
  json<T = Record<string, unknown>>(path: string): Promise<T>;
  post(path: string, body?: unknown): Promise<{ status: number; data: Record<string, unknown> }>;
}

export async function startReviewUi(t: TestContext, env: Record<string, string>): Promise<ReviewClient> {
  const child: ChildProcess = spawn(process.execPath, [REVIEW_ENTRY], {
    env: {
      PATH: process.env["PATH"] ?? "",
      AUTOPILOT_REVIEW_LISTEN: "127.0.0.1:0",
      AUTOPILOT_REVIEW_STATIC: STATIC,
      // Never the real runs/services: a Hermes running there must not change what a test sees.
      AUTOPILOT_SERVICES_DIR: mkdtempSync(join(tmpdir(), "autopilot-services-")),
      // The first start imports autopilot.env from the checkout; a test must not import this Mac's own.
      AUTOPILOT_ENV_FILE: join(mkdtempSync(join(tmpdir(), "autopilot-env-")), "autopilot.env"),
      // The settings live in the data directory: never the checkout's user/.
      AUTOPILOT_DATA: mkdtempSync(join(tmpdir(), "autopilot-data-")),
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
    process.stderr.write(chunk);
  });
  t.after(() => {
    child.kill("SIGTERM");
  });
  const url = await new Promise<string>((resolve, reject) => {
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const m = /listening on (\S+)/.exec(output);
      if (m?.[1]) resolve(m[1]);
    });
    child.once("exit", (code) => reject(new Error(`review UI exited with ${String(code)}`)));
  });
  const origin = url.replace(/\/$/, "");
  const get = async (path: string) => {
    const res = await fetch(new URL(path, url));
    return { status: res.status, data: (await res.json()) as Record<string, unknown> };
  };
  return {
    url,
    log: () => output,
    get,
    async json<T>(path: string): Promise<T> {
      const res = await get(path);
      assert.equal(res.status, 200, JSON.stringify(res.data));
      return res.data as T;
    },
    async post(path: string, body: unknown = {}) {
      const res = await fetch(new URL(path, url), {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as Record<string, unknown> };
    },
  };
}
