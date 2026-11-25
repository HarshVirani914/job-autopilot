// The Playwright side of `job-autopilot login`: the agent's Chrome profile in a visible
// window. Chrome holds one process per profile, so this cannot run while the autopilot's own
// browser is up; profileInUse says so before a window is opened.

import { readlinkSync } from "node:fs";
import { join } from "node:path";

import { chromium } from "playwright";

import type { PageSnapshot } from "../boards/session.ts";
import type { BoardPage } from "./login.ts";

/** The pid of the Chrome that has `profile` open, or null: Chrome leaves SingletonLock -> host-pid there. */
export function profileInUse(profile: string): number | null {
  try {
    const pid = Number(/-(\d+)$/.exec(readlinkSync(join(profile, "SingletonLock")))?.[1]);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

/** Opens Chrome on `profile`; close() ends it. */
export async function openBoardBrowser(profile: string): Promise<{ page: BoardPage; close(): Promise<void> }> {
  const context = await chromium.launchPersistentContext(profile, { channel: "chrome", headless: false, viewport: null });
  const page = context.pages()[0] ?? (await context.newPage());
  return {
    page: {
      async goto(url) {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => undefined);
      },
      async snapshot(): Promise<PageSnapshot> {
        const text = await page.locator("body").innerText({ timeout: 3000 }).catch(() => "");
        const password = await page.locator("input[type=password]:visible").count().catch(() => 0);
        return { url: page.url(), text: text.slice(0, 3000), hasPasswordField: password > 0 };
      },
    },
    close: () => context.close(),
  };
}
