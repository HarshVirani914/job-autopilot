// The login preflight: the loop that waits while the user signs in (no browser: a fake page),
// and what a stored result does to the night (the real pipeline server).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";

import { ACCOUNT_URL, readSessions, type PageSnapshot } from "../src/boards/session.ts";
import { runLogin, type BoardPage } from "../src/cli/login.ts";
import { DiscoveryKit } from "./discovery-kit.ts";

/** A page the test steers: what the board shows now, and what each `goto` shows. */
class FakePage implements BoardPage {
  url = "about:blank";
  text = "";
  password = false;
  /** What opening a URL shows, by board host; the user's sign-in flips `signedIn`. */
  signedIn = false;
  gotos: string[] = [];
  async goto(url: string): Promise<void> {
    this.gotos.push(url);
    if (this.signedIn) {
      this.url = url;
      this.password = false;
      this.text = "Your account";
    } else {
      this.url = "https://www.linkedin.com/uas/login";
      this.password = true;
      this.text = "Sign in";
    }
  }
  async snapshot(): Promise<PageSnapshot> {
    return { url: this.url, text: this.text, hasPasswordField: this.password };
  }
}

function deps(page: FakePage, file: string, hooks: { onSleep?: (n: number) => void; skipAt?: number } = {}) {
  let sleeps = 0;
  let clock = Date.parse("2026-11-25T20:00:00.000Z");
  const said: string[] = [];
  return {
    said,
    sleeps: () => sleeps,
    deps: {
      page,
      file,
      say: (m: string) => void said.push(m),
      sleep: async (ms: number) => {
        sleeps += 1;
        clock += ms;
        hooks.onSleep?.(sleeps);
      },
      now: () => new Date(clock),
      skipped: () => hooks.skipAt !== undefined && sleeps >= hooks.skipAt,
    },
  };
}

describe("job-autopilot login", () => {
  const dirs: string[] = [];
  const file = () => {
    const dir = mkdtempSync(join(tmpdir(), "autopilot-login-"));
    dirs.push(dir);
    return join(dir, "board-sessions.json");
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("a board that is already signed in is recorded without waiting", async () => {
    const page = new FakePage();
    page.signedIn = true;
    const f = file();
    const run = deps(page, f);
    const results = await runLogin(["linkedin"], run.deps, { waitMs: 60_000, pollMs: 1000 });
    assert.deepEqual(results, [{ site: "linkedin", status: "logged-in", signedIn: false }]);
    assert.equal(run.sleeps(), 0);
    assert.deepEqual(page.gotos, [ACCOUNT_URL.linkedin]);
    assert.equal(readSessions(f).linkedin?.status, "logged-in");
  });

  test("a signed-out board waits while the user signs in, then confirms on the account page", async () => {
    const page = new FakePage();
    const f = file();
    // The user finishes signing in after the 4th poll; before that the page shows a login form.
    const run = deps(page, f, {
      onSleep: (n) => {
        if (n === 4) {
          page.signedIn = true;
          page.url = "https://www.linkedin.com/feed/";
          page.password = false;
          page.text = "Feed";
        }
      },
    });
    const results = await runLogin(["linkedin"], run.deps, { waitMs: 60_000, pollMs: 1000 });
    assert.deepEqual(results, [{ site: "linkedin", status: "logged-in", signedIn: true }]);
    // It did not open the account page again while the user was still typing: once at the start, once to confirm.
    assert.equal(page.gotos.length, 2);
    assert.match(run.said[0] ?? "", /linkedin: signed out\. Sign in in the window/);
    assert.equal(readSessions(f).linkedin?.status, "logged-in");
  });

  test("nobody signs in: the result is signed out and the board is left alone", async () => {
    const page = new FakePage();
    const f = file();
    const run = deps(page, f);
    const results = await runLogin(["linkedin"], run.deps, { waitMs: 5000, pollMs: 1000 });
    assert.equal(results[0]?.status, "logged-out");
    assert.equal(run.sleeps(), 5);
    assert.match(run.said.at(-1) ?? "", /signed out; its pages are left alone tonight/);
    assert.equal(readSessions(f).linkedin?.status, "logged-out");
  });

  test("Enter skips a board; --check waits for nobody", async () => {
    const f = file();
    const skipped = deps(new FakePage(), f, { skipAt: 2 });
    await runLogin(["linkedin"], skipped.deps, { waitMs: 60_000, pollMs: 1000 });
    assert.equal(skipped.sleeps(), 2);
    const look = deps(new FakePage(), file());
    const results = await runLogin(["linkedin", "xing"], look.deps, { waitMs: 60_000, pollMs: 1000, checkOnly: true });
    assert.deepEqual(results.map((r) => r.status), ["logged-out", "logged-out"]);
    assert.equal(look.sleeps(), 0);
  });

  test("a security check is recorded as a checkpoint, never as signed in", async () => {
    const page = new FakePage();
    page.goto = async (url) => {
      page.gotos.push(url);
      page.url = "https://www.linkedin.com/checkpoint/challenge";
      page.text = "Let's do a quick security check";
      page.password = false;
    };
    const f = file();
    const results = await runLogin(["linkedin"], deps(page, f).deps, { waitMs: 2000, pollMs: 1000, checkOnly: true });
    assert.equal(results[0]?.status, "checkpoint");
    assert.equal(readSessions(f).linkedin?.status, "checkpoint");
  });
});

describe("what the stored result does to a night", () => {
  const kit = new DiscoveryKit();
  before(() => kit.before());
  after(() => kit.after());
  afterEach(() => kit.afterEach());

  function sessions(entries: Record<string, { status: string; hoursAgo: number }>): string {
    const dir = mkdtempSync(join(tmpdir(), "autopilot-sessions-"));
    const path = join(dir, "board-sessions.json");
    const now = Date.parse("2026-11-15T12:00:00.000Z");
    writeFileSync(path, JSON.stringify(Object.fromEntries(Object.entries(entries).map(([site, e]) => [site, { status: e.status, checkedAt: new Date(now - e.hoursAgo * 3_600_000).toISOString() }]))));
    return path;
  }

  test("start_run stops the boards that were signed out or at a security check, and only those", async () => {
    const path = sessions({ linkedin: { status: "logged-out", hoursAgo: 3 }, xing: { status: "checkpoint", hoursAgo: 3 }, stepstone: { status: "logged-in", hoursAgo: 3 } });
    await kit.startServer({ AUTOPILOT_BOARD_SESSIONS: path });
    await kit.startInDiscovery();
    const sites = (await kit.ok("get_board_searches"))["sites"] as { site: string; stopped: { kind: string; detail: string } | null; searches: unknown[] }[];
    const by = (s: string) => sites.find((x) => x.site === s);
    assert.equal(by("linkedin")?.stopped?.kind, "login");
    assert.match(by("linkedin")?.stopped?.detail ?? "", /signed out when checked \d+ h ago; sign in with job-autopilot login/);
    assert.equal(by("xing")?.stopped?.kind, "checkpoint");
    assert.equal(by("stepstone")?.stopped, null);
    assert.equal(by("indeed")?.stopped, null);
    assert.deepEqual(by("linkedin")?.searches, [], "a stopped board has no searches");
    const refused = await kit.h.call("use_site", { site: "linkedin", action: "view" });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /linkedin is stopped for the night/);
  });

  test("a result older than two days, or none, stops nothing", async () => {
    const path = sessions({ linkedin: { status: "logged-out", hoursAgo: 72 } });
    await kit.startServer({ AUTOPILOT_BOARD_SESSIONS: path });
    await kit.startInDiscovery();
    const sites = (await kit.ok("get_board_searches"))["sites"] as { stopped: unknown }[];
    assert.ok(sites.every((s) => s.stopped === null));
  });
});
