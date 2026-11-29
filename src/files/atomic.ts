// Writing a file so that a reader, or a crash, never sees half of it: the content goes to a
// temporary file beside the target, is flushed to disk, and replaces the target with one
// rename. Every place that rewrites a file other processes read (the vault, the review
// UI's settings, board sessions, run summaries, the Hermes profile) uses this.

import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface AtomicWriteOptions {
  /**
   * The file's permissions. Without it an existing file keeps its permissions and a new one
   * gets 0644. Set it for files that must stay private (the vault is 0600).
   */
  mode?: number;
  /**
   * Looks at the finished temporary file before it replaces the target (it receives the
   * temporary file's path). Throwing keeps the target as it was and removes the temporary file.
   */
  check?: (tempPath: string) => void;
}

const DEFAULT_MODE = 0o644;
let counter = 0;

function existingMode(path: string): number | undefined {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return undefined;
  }
}

/** Replaces `path` with `data` in one step; its folder is made when it is missing. */
export function writeFileAtomic(path: string, data: string | Uint8Array, options: AtomicWriteOptions = {}): void {
  mkdirSync(dirname(path), { recursive: true });
  const mode = options.mode ?? existingMode(path) ?? DEFAULT_MODE;
  // Named by process and call, so two writers of one file never share a temporary file.
  const temp = `${path}.tmp-${process.pid}-${counter++}`;
  try {
    const fd = openSync(temp, "wx", mode);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(temp, mode); // the umask may have narrowed the mode given to openSync
    options.check?.(temp);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** `writeFileAtomic` for a value saved as indented JSON with a final newline. */
export function writeJsonAtomic(path: string, value: unknown, options: AtomicWriteOptions = {}): void {
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`, options);
}
