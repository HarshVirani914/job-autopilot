// `otium update` and the doctor's "is this copy current" checks: whether the clone is behind
// origin/main, whether the installed packages or the dashboard build are older than their
// sources, and the update that fixes all three. Works on a git clone only; changes nothing
// the user wrote (data, autopilot.env and runs/ are untracked).

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import type { Check } from "./checks.ts";
import type { Context } from "./context.ts";
import { refreshMenubar } from "./menubar.ts";

const BRANCH = "main";
const REMOTE = `origin/${BRANCH}`;
const GIT_ENV = { GIT_TERMINAL_PROMPT: "0" };

export type Position =
  | { kind: "no-git" }
  | { kind: "other-branch"; branch: string }
  | { kind: "unknown"; reason: string }
  | { kind: "current"; head: string }
  | { kind: "behind"; head: string; commits: number | null };

async function git(ctx: Context, ...args: string[]): Promise<{ code: number; out: string }> {
  const r = await ctx.system.run("git", args, { cwd: ctx.root, env: GIT_ENV });
  return { code: r.code, out: r.stdout.trim() };
}

/** Where this clone stands against origin/main. `fetch` asks the remote; without it the last fetched state is used. */
export async function position(ctx: Context, fetch: boolean): Promise<Position> {
  if (!ctx.system.exists(join(ctx.root, ".git"))) return { kind: "no-git" };
  const branch = (await git(ctx, "rev-parse", "--abbrev-ref", "HEAD")).out;
  if (branch !== BRANCH) return { kind: "other-branch", branch };
  if (fetch) {
    const f = await git(ctx, "fetch", "--quiet", "origin", BRANCH);
    if (f.code !== 0) return { kind: "unknown", reason: "could not reach the remote" };
  }
  const head = (await git(ctx, "rev-parse", "HEAD")).out;
  const remote = await git(ctx, "rev-parse", REMOTE);
  if (remote.code !== 0) return { kind: "unknown", reason: `no ${REMOTE} to compare with` };
  if (remote.out === head) return { kind: "current", head: head.slice(0, 7) };
  // Ahead of the remote (a contributor's own commits) counts as current.
  if ((await git(ctx, "merge-base", "--is-ancestor", REMOTE, "HEAD")).code === 0) return { kind: "current", head: head.slice(0, 7) };
  // A shallow clone cannot count the commits it does not have the history for.
  const shallow = (await git(ctx, "rev-parse", "--is-shallow-repository")).out === "true";
  const n = shallow ? null : Number((await git(ctx, "rev-list", "--count", `HEAD..${REMOTE}`)).out);
  return { kind: "behind", head: head.slice(0, 7), commits: n !== null && Number.isFinite(n) ? n : null };
}

function newest(path: string): number {
  if (!existsSync(path)) return 0;
  const s = statSync(path);
  if (!s.isDirectory()) return s.mtimeMs;
  let latest = 0;
  for (const name of readdirSync(path)) latest = Math.max(latest, newest(join(path, name)));
  return latest;
}

/** What is installed or built from older sources than the checkout has: the npm packages and the dashboard. */
export function stale(root: string): { packages: boolean; web: boolean } {
  const older = (source: string[], product: string) => existsSync(product) && Math.max(...source.map(newest)) > newest(product);
  const packages = older([join(root, "package-lock.json")], join(root, "node_modules", ".package-lock.json"));
  const dist = join(root, "web", "dist", "index.html");
  const web = !existsSync(dist) || older([join(root, "web", "src"), join(root, "web", "index.html"), join(root, "web", "package-lock.json")], dist);
  return { packages, web };
}

/** The doctor's "Otium" section: the command on the PATH, behind origin/main, packages or dashboard build out of date. */
export async function updateChecks(ctx: Context, options: { online: boolean }): Promise<Check[]> {
  const S = "Otium";
  const fix = "otium update";
  const out: Check[] = [];
  out.push(
    ctx.system.which("otium")
      ? { section: S, label: "otium command", status: "ok" }
      : { section: S, label: "otium command", status: "warn", detail: "not on your PATH, so it only works as ./otium in this folder", fix: "./otium init finish" },
  );
  const at = await position(ctx, options.online);
  if (at.kind === "behind") {
    out.push({ section: S, label: "Version", status: "warn", detail: at.commits ? `${at.commits} new commits on ${REMOTE}` : `behind ${REMOTE}`, fix });
  } else if (at.kind === "current") {
    out.push({ section: S, label: "Version", status: "ok", detail: `${at.head}, up to date` });
  } else if (at.kind === "other-branch") {
    out.push({ section: S, label: "Version", status: "ok", detail: `on branch ${at.branch}, not compared with ${REMOTE}` });
  } else if (at.kind === "unknown") {
    out.push({ section: S, label: "Version", status: "warn", detail: `not checked: ${at.reason}` });
  }
  if (at.kind === "no-git") return out;
  const s = stale(ctx.root);
  if (s.packages) out.push({ section: S, label: "npm packages", status: "warn", detail: "older than package-lock.json", fix });
  if (s.web) out.push({ section: S, label: "Dashboard build", status: "warn", detail: "missing or older than web/src", fix });
  return out;
}

/** `otium update`: fast-forward to origin/main, then reinstall packages and rebuild the dashboard where they are behind. Returns the exit code. */
export async function runUpdate(ctx: Context, say: (line: string) => void): Promise<number> {
  const at = await position(ctx, true);
  if (at.kind === "no-git") {
    say("This copy is not a git clone, so it cannot update itself. Install again with: npm create otium");
    return 1;
  }
  if (at.kind === "other-branch") {
    say(`You are on branch ${at.branch}; otium update follows ${BRANCH}. Switch with: git switch ${BRANCH}`);
    return 1;
  }
  if (at.kind === "unknown") {
    say(`Cannot update: ${at.reason}.`);
    return 1;
  }
  const before = (await git(ctx, "rev-parse", "HEAD")).out;
  let changed: string[] = [];
  if (at.kind === "behind") {
    if ((await git(ctx, "status", "--porcelain", "--untracked-files=no")).out !== "") {
      say("You have uncommitted changes to files Otium ships. Commit or stash them, then run otium update again.");
      return 1;
    }
    const pull = await ctx.system.run("git", ["pull", "--ff-only", "--quiet", "origin", BRANCH], { cwd: ctx.root, env: GIT_ENV });
    if (pull.code !== 0) {
      say(`git pull did not fast-forward (your commits are not on ${REMOTE}): ${pull.stderr.trim()}`);
      return 1;
    }
    const after = (await git(ctx, "rev-parse", "HEAD")).out;
    changed = (await git(ctx, "diff", "--name-only", before, after)).out.split("\n").filter(Boolean);
    say(`Updated ${before.slice(0, 7)} to ${after.slice(0, 7)}.`);
  } else {
    say("Already on the newest version.");
  }
  const s = stale(ctx.root);
  const lock = changed.some((f) => f === "package.json" || f === "package-lock.json");
  const web = changed.some((f) => f.startsWith("web/"));
  if (lock || s.packages) {
    say("Installing the npm packages...");
    if ((await ctx.system.interactive("npm", ["ci", "--no-audit", "--no-fund"], { cwd: ctx.root })) !== 0) return 1;
  }
  if (web || s.web) {
    say("Building the dashboard...");
    if ((await ctx.system.interactive("npm", ["run", "build:web"], { cwd: ctx.root })) !== 0) return 1;
  }
  if (await refreshMenubar(ctx)) say("Refreshed the menu bar item.");
  if (changed.length > 0) say("Running services keep the old code until you restart them: otium stop, then otium start.");
  say("Check the setup with: otium doctor");
  return 0;
}
