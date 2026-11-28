// Issue #106: the agent's Chrome must not take the Mac's focus. MacFocusKeeper is driven
// with a stand-in for lsappinfo and open: the app in front before and after a call, and
// the open commands it runs.

import assert from "node:assert/strict";
import { test } from "node:test";

import { MacFocusKeeper } from "../src/accounts/focus.ts";

/** A Mac whose front app is `front[i]` at the i-th look; records every open. */
function mac(front: { asn: string; bundle: string }[]) {
  let looks = 0;
  const opened: string[][] = [];
  const run = async (command: string, args: string[]): Promise<string> => {
    if (command.endsWith("lsappinfo") && args[0] === "front") {
      const app = front[Math.min(looks, front.length - 1)];
      looks++;
      return `${app?.asn ?? ""}\n`;
    }
    if (command.endsWith("lsappinfo") && args[0] === "info") {
      const app = front.find((a) => a.asn === args[3]);
      return `"CFBundleIdentifier"="${app?.bundle ?? ""}"\n`;
    }
    if (command.endsWith("open")) opened.push(args);
    return "";
  };
  return { keeper: new MacFocusKeeper({ run, lateMs: 10 }), opened };
}

const TERMINAL = { asn: "ASN:0x0-0x1:", bundle: "com.apple.Terminal" };
const AGENT_CHROME = { asn: "ASN:0x0-0x2:", bundle: "com.google.Chrome" };
const OWN_CHROME = { asn: "ASN:0x0-0x3:", bundle: "com.google.Chrome" };

test("when the agent's Chrome takes the front during a call, the app the user was in gets it back", async () => {
  const { keeper, opened } = mac([TERMINAL, AGENT_CHROME, AGENT_CHROME]);
  assert.equal(await keeper.around(async () => "answer"), "answer");
  assert.deepEqual(opened, [["-b", "com.apple.Terminal"]]);
});

test("nothing is done when the front app did not change, or the user was in a Chrome themselves", async () => {
  const same = mac([TERMINAL, TERMINAL, TERMINAL]);
  await same.keeper.around(async () => undefined);
  const own = mac([OWN_CHROME, AGENT_CHROME, AGENT_CHROME]);
  await own.keeper.around(async () => undefined);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual([same.opened, own.opened], [[], []]);
});

test("a Chrome that comes forward just after the call is caught by the late look, and a failing call still gives the focus back", async () => {
  const late = mac([TERMINAL, TERMINAL, AGENT_CHROME]);
  await late.keeper.around(async () => undefined);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(late.opened, [["-b", "com.apple.Terminal"]]);
  const failing = mac([TERMINAL, AGENT_CHROME]);
  await assert.rejects(failing.keeper.around(async () => Promise.reject(new Error("browser gone"))), /browser gone/);
  assert.deepEqual(failing.opened[0], ["-b", "com.apple.Terminal"]);
});
