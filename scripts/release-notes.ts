// Prints the notes of one version from a Keep a Changelog file, for a GitHub release:
//   node scripts/release-notes.ts CHANGELOG.md 0.1.0
// The notes are the lines under "## [0.1.0] ..." up to the next "## " heading or the link
// references at the end. It exits 1 when the version has no section or the section is empty.

import { readFileSync } from "node:fs";

export function releaseNotes(changelog: string, version: string): string | null {
  const lines = changelog.split("\n");
  const heading = new RegExp(`^## \\[${version.replaceAll(".", "\\.")}\\]`);
  const start = lines.findIndex((l) => heading.test(l));
  if (start === -1) return null;
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## ") || /^\[[^\]]+\]: /.test(line)) break;
    body.push(line);
  }
  const text = body.join("\n").trim();
  return text === "" ? null : text;
}

if (process.argv[1] === import.meta.filename) {
  const [file, version] = process.argv.slice(2);
  if (!file || !version) {
    process.stderr.write("usage: node scripts/release-notes.ts <changelog file> <version>\n");
    process.exit(2);
  }
  const notes = releaseNotes(readFileSync(file, "utf8"), version);
  if (notes === null) {
    process.stderr.write(`${file} has no notes for ${version}\n`);
    process.exit(1);
  }
  process.stdout.write(`${notes}\n`);
}
