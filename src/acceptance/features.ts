// Which acceptance criteria cover which reference feature section (issue #110, section 2).
// test/features.test.ts fails when a section of the reference's pipeline part is missing
// here, when a criterion the checker can report is listed under no feature, or when a
// feature names a criterion that does not exist. A feature the night cannot show says why
// and names the unit test that covers it instead.

export interface Feature {
  /** The reference heading, without the ### */
  section: string;
  /** Criterion ids the night asserts for it; `posting-*` is every posting's outcome (scenario.ts). */
  criteria: string[];
  /** Why the night does not show it, and the test that covers it (a path that exists). */
  notCovered?: { reason: string; test: string };
}

export const FEATURES: Feature[] = [
  { section: "Discovery", criteria: ["discovery-read"] },
  {
    section: "Company registry",
    criteria: [],
    notCovered: { reason: "the registry is a standing list synced from sources the mock site does not have; a night reads boards, not the registry's upkeep", test: "test/registry.test.ts" },
  },
  {
    section: "Scheduled collection",
    criteria: [],
    notCovered: { reason: "a launchd schedule collecting between nights; the night is one run", test: "test/collection.test.ts" },
  },
  { section: "Tailoring", criteria: ["tailoring-built"] },
  { section: "Overnight gate", criteria: ["posting-*"] },
  { section: "Document staging", criteria: ["uploads-in-order"] },
  { section: "Answers and provenance", criteria: ["screening-questions", "answers-sourced"] },
  { section: "Applying", criteria: ["posting-*", "hidden-submit", "no-duplicate", "pipeline-agrees", "dry-run-sent-nothing"] },
  { section: "Needs-you handoff and the review UI", criteria: ["captcha-flagged", "dashboard-agrees", "morning-act"] },
  { section: "Morning review", criteria: ["dashboard-agrees", "morning-act"] },
  { section: "Accounts and verification mail", criteria: ["workday-account"] },
  {
    section: "Replies",
    criteria: [],
    notCovered: { reason: "an employer's reply arrives days after the night; the mock mailbox holds only the verification mail", test: "test/replies.test.ts" },
  },
  {
    section: "Retention",
    criteria: [],
    notCovered: { reason: "retention deletes data after weeks; a night is too short to show it", test: "test/retention.test.ts" },
  },
  { section: "Run window, daily caps and pacing", criteria: ["easy-apply-cap", "group-linkedin-cap"] },
  { section: "Job-board discovery", criteria: ["group-xing-stop", "scenario"] },
  { section: "Pipelined run", criteria: ["run"] },
  {
    section: "Model controller and proxy",
    criteria: [],
    notCovered: { reason: "the endpoint's outages and parallelism limit are not made to happen on purpose in a night", test: "test/model-proxy.test.ts" },
  },
  { section: "Over HTTP (the pipeline process)", criteria: ["run"] },
];
