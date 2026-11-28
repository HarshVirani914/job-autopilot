# Test user data directory

A small user data directory (ADR 0001) for the tailoring tests. The `cv/*.mjs` scripts are
fakes of the CV commands with their command line, exit codes and output files;
`FAKE_CV_FAIL=build,check-truth` makes the named ones fail. The tracker and provisional
decisions are the real code (`src/cv/tracker.ts`, `src/cv/provisional.ts`). The tests copy
this folder, since tailoring writes `applications/` and `library/provisional.yml`.
