// What differs between macOS, Linux and Windows for finding the user's agents: how a command
// is looked up (the PATH separator, PATHEXT and npm's .cmd shims, the folders a login shell
// would add), and where the home and config folders are. Everything else in src/agents/ is
// the same on every platform. Reads only; nothing here writes or runs anything.

import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";

/** The operating systems the agent lookup supports. */
export type PlatformName = "darwin" | "linux" | "win32";

export interface Platform {
  name: PlatformName;
  home: string;
  env: Record<string, string | undefined>;
  /** Whether a file exists (the seam the tests fake). */
  exists(path: string): boolean;
}

export function realPlatform(env: Record<string, string | undefined> = process.env, home: string = process.env["HOME"] ?? process.env["USERPROFILE"] ?? ""): Platform {
  const name = process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";
  return { name, home, env, exists: existsSync };
}

const sep = (p: Platform): string => (p.name === "win32" ? ";" : ":");
const joiner = (p: Platform) => (p.name === "win32" ? win32.join : posix.join);

/** Folders a login shell would add that a service's own PATH (launchd's, a scheduler's) lacks. */
export function extraBinFolders(p: Platform): string[] {
  const j = joiner(p);
  if (p.name === "win32") {
    const local = p.env["LOCALAPPDATA"] ?? j(p.home, "AppData", "Local");
    const roaming = p.env["APPDATA"] ?? j(p.home, "AppData", "Roaming");
    return [j(roaming, "npm"), j(local, "agy", "bin"), j(local, "Programs", "claude"), j(p.home, ".local", "bin")];
  }
  const dirs = [j(p.home, ".local", "bin"), j(p.home, ".npm-global", "bin"), j(p.home, ".bun", "bin"), j(p.home, ".cargo", "bin"), "/usr/local/bin"];
  if (p.name === "darwin") dirs.push("/opt/homebrew/bin");
  return dirs;
}

/** Extensions Windows tries after a bare command name: PATHEXT, with npm's shims always. */
function extensions(p: Platform): string[] {
  if (p.name !== "win32") return [""];
  const fromEnv = (p.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  return ["", ...new Set([...fromEnv, ".cmd", ".exe"])];
}

/** The path of `command` on the service's PATH or in the extra login-shell folders; null if absent. A command with a folder in it is checked as given. */
export function findCommand(p: Platform, command: string): string | null {
  const isPath = command.includes("/") || (p.name === "win32" && command.includes("\\"));
  const exts = extensions(p);
  if (isPath) return exts.map((e) => command + e).find((c) => p.exists(c)) ?? null;
  const dirs = [...(p.env["PATH"] ?? p.env["Path"] ?? "").split(sep(p)), ...extraBinFolders(p)].filter((d) => d !== "");
  const j = joiner(p);
  for (const dir of dirs) for (const e of exts) {
    const candidate = j(dir, command + e);
    if (p.exists(candidate)) return candidate;
  }
  return null;
}

/** The folder an agent keeps its config in, after its own environment override. */
export function configFolder(p: Platform, override: string | undefined, fallback: string[]): string {
  return override && override !== "" ? override : joiner(p)(p.home, ...fallback);
}
