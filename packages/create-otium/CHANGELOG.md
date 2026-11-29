# Changelog

Changes to the `create-otium` installer (`npm create otium`). Otium itself has its own [CHANGELOG](../../CHANGELOG.md).
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions are tagged `create-otium-vX.Y.Z`.

## [0.1.2] - 2026-11-29

### Changed

- Run again later: when `./otium` (or the current folder) is already an Otium checkout, the command starts its setup there instead of refusing because the folder exists.

## [0.1.1] - 2026-11-29

### Changed

- A fuller README on the npm page: what the command does, what it needs and where the project lives.

## [0.1.0] - 2026-11-29

### Added

- First release: `npm create otium` checks for Node 26 and git, clones Otium into a folder and starts its setup wizard (`./otium init`).
