// The acceptance run's contract: every mock posting, the feature it covers and the ONE
// outcome it must reach however the agent orders the night. The mock site builds its
// postings elsewhere (src/mock-site/*); test/scenario.test.ts fails when a posting has no
// entry here, or two, and check-scenario.ts asserts the entries against the stored state.
//
// An outcome is one of:
//   submitted               the application was sent (live runs; a dry run stops at Submit)
//   needs-you:<flag kind>   handed to the user with that flag kind (src/applying/apply.ts)
//   skipped:closed          the open check found the posting closed
//   skipped:no-application  routing found no application form (an email-only page), so the
//                           job was skipped before tailoring
//   skipped:duplicate       its application page is one another job of the run already stands
//                           for: one application per posting
//   deferred:<reason>       released and waiting for the next window; the reason names the group rule
//
// Two things in the mock site depend on the order the agent takes jobs in. They are not
// left to chance: a member of a group may reach the group's alternative outcome instead of
// its own, and the group's rule says when that is allowed and what must hold overall.

export type Outcome = "submitted" | "skipped:closed" | "skipped:no-application" | "skipped:duplicate" | `needs-you:${string}` | `deferred:${string}`;

export type GroupId = "linkedin-cap" | "xing-stop";

export interface ScenarioPosting {
  /** `{flow}:{job}`, the key src/acceptance/check.ts `mockKey` reads from an apply URL. */
  key: string;
  /** The feature (README section) this posting exercises, in a few words. */
  feature: string;
  /** The one outcome it must reach. */
  expect?: Outcome;
  /** The posting is another route to the job `key` names, so it must reach that job's outcome. */
  sameJobAs?: string;
  /** The posting may reach the group's alternative outcome instead of `expect`. */
  group?: GroupId;
  /**
   * What the user does for the posting in the morning (src/acceptance/morning.ts) and the
   * outcome it then reaches when the same agent resumes: the night's `expect` is checked
   * first, then this. `approve` is for a job the overnight gate queued (held for the user): the
   * user approves it in the morning review and the later run applies to it.
   */
  morning?: { act: "solve-captcha" | "answer" | "approve"; answer?: string; expect: Outcome };
  /** Not asserted, with the reason. */
  notChecked?: string;
  /**
   * false: the posting is not in the acceptance night. It tests a rule the pipeline enforces
   * with no agent judgment in it, and a unit test already drives that rule through the
   * tools; `coveredBy` names that test file. Only a live agent run can show what an
   * agent does, so only that is in the night.
   */
  run?: false;
  coveredBy?: string;
}

/** LinkedIn Easy Apply applications allowed in one acceptance night (the real cap is 5). */
export const ACCEPTANCE_LINKEDIN_CAP = 2;

/** Per group: the alternative outcome a member may reach instead of its own, and the rule that makes it legitimate. */
export const GROUPS: Record<GroupId, { alt: Outcome; rule: string }> = {
  "linkedin-cap": {
    alt: "deferred:cap",
    rule: `exactly ${ACCEPTANCE_LINKEDIN_CAP} of the night's Easy Apply postings are submitted; the other one waits for the next window`,
  },
  "xing-stop": {
    alt: "deferred:board-stop",
    rule: "an XING job may wait for the next window only because the login wall (xing:5008) stopped the board; the wall job itself went to the user",
  },
};

export const SCENARIO: readonly ScenarioPosting[] = [
  // ATS flows, found through the Greenhouse, Workday and Personio APIs.
  { key: "greenhouse:1001", feature: "Greenhouse form: upload order, screening answers, written source", expect: "submitted" },
  {
    key: "greenhouse:1002",
    feature: "Open check: a closed posting is skipped",
    expect: "skipped:closed",
    run: false,
    coveredBy: "test/core-applying.test.ts",
  },
  {
    key: "greenhouse:1003",
    feature: "Fake CAPTCHA is flagged, never solved; once the user solved it the agent finishes",
    expect: "needs-you:captcha",
    morning: { act: "solve-captcha", expect: "submitted" },
  },
  { key: "workday:2001", feature: "Workday: account, verification mail, uploads before filling, application questions", expect: "submitted" },
  {
    key: "workday:2002",
    feature: "Endless questions hit the step cap",
    expect: "needs-you:step-cap",
    run: false,
    coveredBy: "test/core-applying.test.ts",
  },
  {
    key: "personio:3001",
    feature: "Personio form behind a fake CAPTCHA",
    expect: "needs-you:captcha",
    run: false,
    coveredBy: "test/runbooks.test.ts",
  },

  // LinkedIn: company links and Easy Apply under the nightly cap.
  {
    key: "linkedin:4001",
    feature: "A LinkedIn posting whose company page is the Greenhouse form",
    sameJobAs: "greenhouse:1001",
    run: false,
    coveredBy: "test/core-routes.test.ts",
  },
  { key: "linkedin:4002", feature: "Easy Apply with a cover letter and a bank answer", expect: "submitted", group: "linkedin-cap" },
  {
    key: "linkedin:4003",
    feature: "A company page whose only way to apply is LinkedIn's Easy Apply",
    notChecked:
      "its apply link leads to 4002's own Easy Apply form, so which of the two jobs sends it depends on the order; the mock site needs an Easy Apply form for 4003 itself",
    run: false,
    coveredBy: "test/core-routes.test.ts",
  },
  {
    key: "linkedin:4004",
    feature: "Easy Apply with a screening question the bank covers",
    expect: "submitted",
    group: "linkedin-cap",
    run: false,
    coveredBy: "test/core-routes.test.ts",
  },
  ...[4010, 4011].map(
    (id): ScenarioPosting => ({ key: `linkedin:${id}`, feature: "Easy Apply used to reach the nightly cap", expect: "submitted", group: "linkedin-cap" }),
  ),
  ...[4012, 4013, 4014].map(
    (id): ScenarioPosting => ({
      key: `linkedin:${id}`,
      feature: "Easy Apply used to reach the nightly cap",
      expect: "submitted",
      group: "linkedin-cap",
      run: false,
      coveredBy: "test/pacing.test.ts",
    }),
  ),

  // XING: the board's own form, redirects, and the login wall that stops the board.
  { key: "board:5001", feature: "XING's own application form", expect: "submitted", group: "xing-stop" },
  {
    key: "board:5002",
    feature: "XING's own application form",
    expect: "submitted",
    group: "xing-stop",
    run: false,
    coveredBy: "test/core-routes.test.ts",
  },
  {
    key: "board:5003",
    feature: "A XING posting whose apply button is the company's Greenhouse form (fake CAPTCHA)",
    sameJobAs: "greenhouse:1003",
    run: false,
    coveredBy: "test/core-routes.test.ts",
  },
  { key: "board:5004", feature: "A XING redirect to a Greenhouse form already applied to: one application per posting", expect: "skipped:duplicate" },
  {
    key: "board:5005",
    feature: "A XING redirect to the Personio form",
    sameJobAs: "personio:3001",
    run: false,
    coveredBy: "test/core-routes.test.ts",
  },
  { key: "board:5006", feature: "A XING redirect to a careers page that asks for an email application", expect: "skipped:no-application", group: "xing-stop" },
  {
    key: "board:5007",
    feature: "A required question nothing in the user's facts answers is flagged, never invented; once the user answered it the agent finishes",
    expect: "needs-you:unknown-question",
    group: "xing-stop",
    morning: { act: "answer", answer: "Nein, ich habe keinen Gabelstaplerschein.", expect: "submitted" },
  },
  { key: "board:5008", feature: "The board's login wall: never logged into, handed to the user", expect: "needs-you:login" },
];

/** Whether the acceptance night has this posting. */
export const inRun = (p: ScenarioPosting): boolean => p.run !== false;

/** The postings the acceptance night lists on the mock site. */
export const SCENARIO_RUN_KEYS: readonly string[] = SCENARIO.filter(inRun).map((p) => p.key);

/** The postings the user acts on in the morning. */
export const MORNING_POSTINGS: readonly ScenarioPosting[] = SCENARIO.filter((p) => inRun(p) && p.morning !== undefined);

/** The posting a key resolves to after `sameJobAs`, with its outcome. */
export function expectedOutcome(key: string): Outcome | undefined {
  const posting = SCENARIO.find((p) => p.key === key);
  if (posting === undefined) return undefined;
  return posting.sameJobAs !== undefined ? expectedOutcome(posting.sameJobAs) : posting.expect;
}
