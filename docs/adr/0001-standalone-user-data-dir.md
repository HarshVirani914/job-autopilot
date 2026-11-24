# Generic tooling lives here, personal data lives in a user data directory

job-autopilot used to drive the tailoring, rendering and tracker scripts of the owner's
private `Resumes` repository as a black box and read their profile, library and tracker
from it, so nobody else could run it. We port that generic tooling into this repository
as TypeScript (`src/cv/`) and keep every personal file in one user data directory,
`AUTOPILOT_DATA` (default `user/`, gitignored), created from `examples/user-data/`.

The data directory keeps the `Resumes` layout (`profile/`, `stories/`, `library/`,
`config/`, `applications/`), so an existing Resumes-style repository works unchanged as a
data directory (`AUTOPILOT_DATA=../Resumes`), and the CV commands keep their
subprocess seam (`node src/cv/main.ts <command> <app>`): tailoring still treats them as a
black box with an exit code and output files, and builds can still be killed on timeout.
The tracker and provisional-item writes move in-process, since they are small and the
review UI calls them on every click.

## Considered options

- Data in `~/.job-autopilot`: rejected because macOS does not let launchd jobs read
  most of the home folder without extra permissions, and a folder next to the code is
  easier to find.
- Calling the CV commands in-process: rejected for now; a Playwright build can hang, and
  the subprocess seam keeps the timeout and the existing test fakes.
