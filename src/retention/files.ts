// Deleting artefact files safely: a path is resolved first and refused when it is not inside
// its artefact folder, and a link is never followed, it is removed itself. Owns that rule;
// which files are due is the caller's to say.

import { lstatSync, readdirSync, realpathSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

export const RETENTION_DAYS = 15;
export const defaultLogsDir = "runs/logs";

/** Deletes every file under `root` older than the cutoff, and the folders that empties; returns the files. */
export function sweepTree(root: string, cutoffMs: number): string[] {
  const deleted: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of listDir(dir)) {
      if (entry.directory) {
        visit(entry.path);
        removeIfEmpty(root, entry.path);
      } else if (entry.mtimeMs < cutoffMs && remove(root, entry.path)) {
        deleted.push(entry.path);
      }
    }
  };
  visit(root);
  return deleted;
}

export interface Entry {
  name: string;
  path: string;
  /** A real folder; a link to one is not a folder here, so it is never entered. */
  directory: boolean;
  mtimeMs: number;
}

/** The entries of a folder; empty when it cannot be read. */
export function listDir(dir: string): Entry[] {
  const base = resolve(dir);
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return [];
  }
  const entries: Entry[] = [];
  for (const name of names) {
    const path = join(base, name);
    try {
      const stat = lstatSync(path);
      entries.push({ name, path, directory: stat.isDirectory(), mtimeMs: stat.mtimeMs });
    } catch {
      // Gone since the listing.
    }
  }
  return entries;
}

/**
 * Deletes `target` if it lies inside `root`: both are resolved first, the target's parent
 * is resolved through links too, and a link at `target` is removed without touching what
 * it points at. Returns whether something was deleted.
 */
export function remove(root: string, target: string): boolean {
  const base = resolve(root);
  const path = resolve(target);
  if (!path.startsWith(base + sep)) return false;
  try {
    lstatSync(path);
    const parent = realpathSync(dirname(path));
    const real = realpathSync(base);
    if (parent !== real && !parent.startsWith(real + sep)) return false;
  } catch {
    return false;
  }
  rmSync(path, { recursive: true, force: true });
  return true;
}

/** Removes a folder inside `root` when it holds nothing. */
export function removeIfEmpty(root: string, dir: string): void {
  const base = resolve(root);
  const path = resolve(dir);
  if (!path.startsWith(base + sep)) return;
  try {
    if (lstatSync(path).isDirectory() && readdirSync(path).length === 0) rmdirSync(path);
  } catch {
    // Not empty, or gone.
  }
}
