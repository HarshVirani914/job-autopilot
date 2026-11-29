#!/usr/bin/env node
// npm create otium [folder]: clones Otium and starts its setup wizard (./otium init).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const REPO = "https://github.com/HarshVirani914/otium.git";
const major = Number(process.versions.node.split(".")[0]);
if (major < 26) {
  console.error(`Otium needs Node 26 or newer; this is ${process.version}. Update it with: brew upgrade node`);
  process.exit(1);
}
const dir = resolve(process.argv[2] ?? "otium");
if (existsSync(dir)) {
  console.error(`${dir} already exists. Pick another folder: npm create otium my-folder`);
  process.exit(1);
}
const run = (cmd, args, options = {}) => spawnSync(cmd, args, { stdio: "inherit", ...options });
if (run("git", ["--version"], { stdio: "ignore" }).status !== 0) {
  console.error("Otium needs git. Install it with: xcode-select --install");
  process.exit(1);
}
console.log(`Cloning Otium into ${dir} ...`);
if (run("git", ["clone", "--depth", "1", REPO, dir]).status !== 0) process.exit(1);
console.log("Starting the setup wizard ...");
process.exit(run("./otium", ["init"], { cwd: dir }).status ?? 1);
