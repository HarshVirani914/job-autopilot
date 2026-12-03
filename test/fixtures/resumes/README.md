# Test tailoring fixtures

A small approved fact library in the user data directory layout (ADR 0001), copied by the
tests that tailor a job, since tailoring writes `library/provisional.yml`. The `cv/*.mjs`
scripts are fakes of the CV commands with their command line and output files, run through
`../fake-cv.mjs`; `FAKE_CV_FAIL=build,check-truth` makes the named ones fail.
