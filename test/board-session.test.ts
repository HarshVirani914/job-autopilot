// The board session check (login preflight): what a page after the account URL says about
// whether the board's session is still signed in, and the stored result. Pure.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { ACCOUNT_URL, ago, classifySession, readSessions, sessionAgeHours, writeSession } from "../src/boards/session.ts";
import { SITES } from "../src/boards/sites.ts";

const page = (url: string, text = "", hasPasswordField = false) => ({ url, text, hasPasswordField });

describe("classifySession", () => {
  test("staying on the account page is signed in, on every board", () => {
    for (const site of SITES) assert.equal(classifySession(site, page(ACCOUNT_URL[site], "Your account")), "logged-in", site);
  });

  test("a signed-in Indeed is sent from the account page to its settings pages and is still signed in", () => {
    assert.equal(classifySession("indeed", page("https://secure.indeed.com/settings/account?hl=de_DE&service=my", "Kontoeinstellungen")), "logged-in");
  });

  test("a login or authwall page, or a password field, is signed out", () => {
    assert.equal(classifySession("linkedin", page("https://www.linkedin.com/authwall?trk=x")), "logged-out");
    assert.equal(classifySession("linkedin", page("https://www.linkedin.com/uas/login?session_redirect=feed")), "logged-out");
    assert.equal(classifySession("xing", page("https://login.xing.com/?dest_url=settings")), "logged-out");
    assert.equal(classifySession("indeed", page("https://secure.indeed.com/auth?continue=account")), "logged-out");
    assert.equal(classifySession("indeed", page("https://secure.indeed.com/settings/account", "Login", true)), "logged-out");
    assert.equal(classifySession("stepstone", page("https://www.stepstone.de/candidate/home", "Anmelden", true)), "logged-out");
  });

  test("a security check is a checkpoint, never read as signed in or out", () => {
    assert.equal(classifySession("linkedin", page("https://www.linkedin.com/checkpoint/challenge", "Let's do a quick security check")), "checkpoint");
    assert.equal(classifySession("indeed", page("https://de.indeed.com/account/view", "Verify you are human")), "checkpoint");
    assert.equal(classifySession("indeed", page("https://de.indeed.com/", "Additional Verification Required Ray ID")), "checkpoint");
  });

  test("the board's landing page or another host is no proof of a session", () => {
    assert.equal(classifySession("xing", page("https://www.xing.com/")), "logged-out");
    assert.equal(classifySession("linkedin", page("https://example.com/feed/")), "logged-out");
    assert.equal(classifySession("linkedin", page("not a url")), "logged-out");
  });
});

describe("the stored result", () => {
  test("one board's result is kept next to the others, and a missing or broken file is no result", () => {
    const dir = mkdtempSync(join(tmpdir(), "autopilot-sessions-"));
    try {
      const file = join(dir, "runs", "board-sessions.json");
      assert.deepEqual(readSessions(file), {});
      writeSession(file, "linkedin", { status: "logged-in", checkedAt: "2026-11-25T10:00:00.000Z" });
      writeSession(file, "xing", { status: "logged-out", checkedAt: "2026-11-25T10:05:00.000Z" });
      writeSession(file, "linkedin", { status: "checkpoint", checkedAt: "2026-11-25T11:00:00.000Z" });
      assert.deepEqual(readSessions(file), {
        linkedin: { status: "checkpoint", checkedAt: "2026-11-25T11:00:00.000Z" },
        xing: { status: "logged-out", checkedAt: "2026-11-25T10:05:00.000Z" },
      });
      writeFileSync(file, "{ nope");
      assert.deepEqual(readSessions(file), {});
      writeFileSync(file, JSON.stringify({ linkedin: { status: "bogus", checkedAt: "x" } }));
      assert.deepEqual(readSessions(file), {});
      assert.match(readFileSync(join(dir, "runs", "board-sessions.json"), "utf8"), /bogus/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("age is told in hours then days", () => {
    const now = new Date("2026-11-25T12:00:00.000Z");
    assert.equal(ago(sessionAgeHours({ status: "logged-in", checkedAt: "2026-11-25T11:50:00.000Z" }, now)), "just now");
    assert.equal(ago(sessionAgeHours({ status: "logged-in", checkedAt: "2026-11-25T09:00:00.000Z" }, now)), "3 h ago");
    assert.equal(ago(sessionAgeHours({ status: "logged-in", checkedAt: "2026-11-20T12:00:00.000Z" }, now)), "5 days ago");
  });
});
