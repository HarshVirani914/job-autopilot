// Keeps the agent's Chrome from taking the Mac's focus (#106). Chrome comes to the front
// when Playwright launches it and when a tab is brought forward, which pulls the user out of
// whatever they are doing. Around each agent browser call the browser proxy notes the app in
// front (lsappinfo, no permission needed); when Chrome took the front during the call, the
// app that had it is activated again (open -b). The browser keeps working behind other
// windows: Playwright starts Chrome without background throttling.
//
// Only when the app in front changed to a Chrome during the call: if the user was in their own
// Chrome already, nothing is done (both share one bundle id, so the right one could not be
// named). Review's Resolve brings the tab forward through its own session, not the proxy,
// so taking over a tab still shows it.

import { execFile } from "node:child_process";

export interface FocusKeeper {
  /** Runs `call`, then gives the focus back if a Chrome took it meanwhile. */
  around<T>(call: () => Promise<T>): Promise<T>;
}

export const NO_FOCUS_KEEPER: FocusKeeper = { around: (call) => call() };

const CHROME = /^com\.google\.Chrome|^org\.chromium\./;

interface FrontApp {
  asn: string;
  bundle: string | null;
}

type Run = (command: string, args: string[]) => Promise<string>;

const run: Run = (command, args) =>
  new Promise((resolve) => {
    execFile(command, args, { timeout: 2000 }, (error, stdout) => resolve(error ? "" : String(stdout)));
  });

export class MacFocusKeeper implements FocusKeeper {
  readonly #run: Run;
  readonly #lateMs: number;

  /** `lateMs`: a launching Chrome can come forward just after the call; looked at again then. */
  constructor(options: { run?: Run; lateMs?: number } = {}) {
    this.#run = options.run ?? run;
    this.#lateMs = options.lateMs ?? 800;
  }

  async around<T>(call: () => Promise<T>): Promise<T> {
    const before = await this.#front();
    try {
      return await call();
    } finally {
      if (before && !(before.bundle && CHROME.test(before.bundle))) {
        await this.#restore(before);
        setTimeout(() => void this.#restore(before), this.#lateMs).unref();
      }
    }
  }

  async #restore(before: FrontApp): Promise<void> {
    const now = await this.#front();
    if (!now || now.asn === before.asn || !now.bundle || !CHROME.test(now.bundle) || !before.bundle) return;
    await this.#run("/usr/bin/open", ["-b", before.bundle]).catch(() => undefined);
  }

  async #front(): Promise<FrontApp | null> {
    const asn = (await this.#run("/usr/bin/lsappinfo", ["front"])).trim();
    if (!/^ASN:/.test(asn)) return null;
    const info = await this.#run("/usr/bin/lsappinfo", ["info", "-only", "bundleid", asn]);
    const m = /bundleID="([^"]+)"|"CFBundleIdentifier"="([^"]+)"/.exec(info);
    return { asn, bundle: m?.[1] ?? m?.[2] ?? null };
  }
}

/** On a Mac with AUTOPILOT_KEEP_FOCUS=1 (the launcher sets it), the keeper; otherwise none. */
export function focusKeeperFromEnv(env: Record<string, string | undefined>): FocusKeeper {
  return process.platform === "darwin" && env["AUTOPILOT_KEEP_FOCUS"] === "1" ? new MacFocusKeeper() : NO_FOCUS_KEEPER;
}
