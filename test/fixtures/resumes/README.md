# Test Resumes repository

A stand-in for Harsh's `Resumes` repository, shaped like it, for the tailoring tests.
The `cv/*.mjs` scripts are fakes with the real scripts' command line, exit codes and
output files; `FAKE_CV_FAIL=build,check-truth` makes the named ones fail. `cv/tracker.mjs`
fakes the tracker script's `add`, `set` and `note` (`FAKE_CV_FAIL=tracker` fails it), and
`cv/provisional.mjs` the promote command's `approve` and `reject` (approved items go to
`library/promoted.yml`; `FAKE_CV_FAIL=provisional` fails it). The tests copy
this folder, since tailoring writes `applications/` and `library/provisional.yml`.
