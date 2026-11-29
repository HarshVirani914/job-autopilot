#!/usr/bin/env node
// npm create otium [folder]: clones Otium and starts its setup wizard (./otium init).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO = "https://github.com/HarshVirani914/otium.git";
const major = Number(process.versions.node.split(".")[0]);
if (major < 26) {
  console.error(`Otium needs Node 26 or newer; this is ${process.version}. Update it with: brew upgrade node`);
  process.exit(1);
}
const run = (cmd, args, options = {}) => spawnSync(cmd, args, { stdio: "inherit", ...options });
const isOtium = (d) => existsSync(join(d, "otium")) && existsSync(join(d, "src", "cli", "main.ts"));
// Run again later: reuse the checkout (this folder, or ./otium) instead of cloning a second one.
const named = process.argv[2];
const dir = resolve(named ?? (isOtium(process.cwd()) ? "." : "otium"));
if (isOtium(dir)) {
  console.log(`Otium is already in ${dir}. Starting its setup ...`);
  process.exit(run("./otium", ["init"], { cwd: dir }).status ?? 1);
}
if (existsSync(dir)) {
  console.error(`${dir} already exists and is not an Otium checkout. Pick another folder: npm create otium my-folder`);
  process.exit(1);
}
if (run("git", ["--version"], { stdio: "ignore" }).status !== 0) {
  console.error("Otium needs git. Install it with: xcode-select --install");
  process.exit(1);
}
console.log(`Cloning Otium into ${dir} ...`);
if (run("git", ["clone", "--depth", "1", REPO, dir]).status !== 0) process.exit(1);
console.log("Starting the setup wizard ...");
process.exit(run("./otium", ["init"], { cwd: dir }).status ?? 1);
