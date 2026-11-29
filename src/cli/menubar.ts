// `otium menubar install|uninstall|status`: a SwiftBar plugin that puts a dot in the macOS menu
// bar showing whether the services run, with Stop in its menu. SwiftBar is not installed by
// Otium; without it the command says how. Owns the plugin file only (scripts/swiftbar-otium.sh).

import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { Context } from "./context.ts";

const PLUGIN_NAME = "otium.10s.sh";

/** SwiftBar's own setting for the plugin folder, or null when it was never opened. */
async function pluginFolder(ctx: Context): Promise<string | null> {
  const r = await ctx.system.run("defaults", ["read", "com.ameba.SwiftBar", "PluginDirectory"]);
  const dir = r.code === 0 ? r.stdout.trim() : "";
  return dir !== "" && ctx.system.exists(dir) ? dir : null;
}

function swiftbarInstalled(ctx: Context): boolean {
  return ctx.system.exists("/Applications/SwiftBar.app") || ctx.system.exists(join(ctx.system.home, "Applications", "SwiftBar.app"));
}

function writePlugin(ctx: Context, file: string): void {
  const template = readFileSync(join(ctx.root, "scripts", "swiftbar-otium.sh"), "utf8");
  // SwiftBar starts plugins with a bare PATH, so the plugin gets the Node that runs Otium now.
  writeFileSync(file, template.replace("__ROOT__", () => ctx.root).replace("__NODE_DIR__", () => dirname(process.execPath)));
  chmodSync(file, 0o755);
}

/** Rewrites the menu bar plugin from the current template when one is installed; does nothing otherwise, so an update never adds it. */
export async function refreshMenubar(ctx: Context): Promise<boolean> {
  if (!swiftbarInstalled(ctx)) return false;
  const folder = await pluginFolder(ctx);
  if (folder === null || !existsSync(join(folder, PLUGIN_NAME))) return false;
  writePlugin(ctx, join(folder, PLUGIN_NAME));
  return true;
}

/** Runs one subcommand and returns the exit code; `say` prints a line. */
export async function runMenubar(ctx: Context, action: string | undefined, say: (line: string) => void): Promise<number> {
  if (action !== "install" && action !== "uninstall" && action !== "status") {
    say("otium menubar install|uninstall|status");
    return 2;
  }
  if (!swiftbarInstalled(ctx)) {
    say("The menu bar item needs SwiftBar (free). Install it with: brew install --cask swiftbar");
    say("Open SwiftBar once and choose a plugin folder, then run otium menubar install.");
    return 1;
  }
  const folder = await pluginFolder(ctx);
  if (folder === null) {
    say("Open SwiftBar once and choose a plugin folder, then run otium menubar install again.");
    return 1;
  }
  const file = join(folder, PLUGIN_NAME);
  if (action === "status") {
    say(existsSync(file) ? `Installed: ${file}` : "Not installed. Run: otium menubar install");
    return 0;
  }
  if (action === "uninstall") {
    rmSync(file, { force: true });
    say("Removed the Otium menu bar item.");
    return 0;
  }
  writePlugin(ctx, file);
  say(`Installed ${file}. A dot appears in the menu bar within 10 seconds (SwiftBar refreshes it).`);
  return 0;
}
