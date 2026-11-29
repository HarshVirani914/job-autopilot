// Changelog extraction for a release: the section of the requested version becomes the
// release notes; an unknown or empty version gives null.

import assert from "node:assert/strict";
import { test } from "node:test";

import { releaseNotes } from "../scripts/release-notes.ts";

const CHANGELOG = `# Changelog

## [Unreleased]

### Added

- Next thing.

## [0.2.0] - 2026-12-01

### Fixed

- A fix.

## [0.1.0] - 2026-11-29

### Added

- First thing.

[Unreleased]: https://example.com/compare/v0.2.0...HEAD
[0.1.0]: https://example.com/releases/tag/v0.1.0

## Earlier work

Old.
`;

test("returns one version's section without its heading or the next section", () => {
  assert.equal(releaseNotes(CHANGELOG, "0.2.0"), "### Fixed\n\n- A fix.");
});

test("stops at the link references", () => {
  assert.equal(releaseNotes(CHANGELOG, "0.1.0"), "### Added\n\n- First thing.");
});

test("a missing version and an empty section give null", () => {
  assert.equal(releaseNotes(CHANGELOG, "9.9.9"), null);
  assert.equal(releaseNotes("## [1.0.0]\n\n## [0.9.0]\n- x\n", "1.0.0"), null);
});
