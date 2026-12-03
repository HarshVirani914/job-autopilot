// `otium login`: the loop that waits while the user signs in, driven with a fake page, and the
// result it stores.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";

import { ACCOUNT_URL, readSessions, type PageSnapshot } from "../src/boards/session.ts";
import { runLogin, type BoardPage } from "../src/cli/login.ts";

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

describe("otium login", () => {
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
