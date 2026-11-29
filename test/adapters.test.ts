// The adapters other than Greenhouse, driven through run_discovery against recorded
// fixture responses (test/fixtures/{system}/).

import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";

import { DiscoveryKit, idIn, SYSTEMS, type BoardView, type JobView, type System } from "./discovery-kit.ts";

const kit = new DiscoveryKit();
before(() => kit.before());
after(() => kit.after());
afterEach(() => kit.afterEach());

async function discoverIn(system: System, ...boards: string[]): Promise<BoardView[]> {
  await kit.startServer();
  await kit.startInDiscovery();
  return kit.discoverFrom(...boards.map((board) => ({ system, board })));
}

/** The fields an adapter normalises, as get_status shows them. */
function shape(job: JobView): Record<string, unknown> {
  const [source] = job.sources;
  return {
    title: job.title,
    company: job.company,
    location: job.location,
    postedAt: job.postedAt,
    applyUrl: source?.applyUrl,
    sourceId: source?.sourceId,
  };
}

describe("Lever adapter", () => {
  test("normalises postings, assembles the description from its lists and skips malformed entries", async () => {
    const [acme] = await discoverIn("lever", "acme");
    assert.deepEqual([acme?.found, acme?.error], [3, null]);
    assert.deepEqual(acme?.rejected, [
      { entry: "lv-1004", reason: "missing title" },
      { entry: '"oops"', reason: "entry is not an object" },
    ]);

    assert.deepEqual(shape(await kit.job("lv-1001", "lever")), {
      title: "Werkstudent Machine Learning (m/w/d)",
      company: "acme",
      location: "Berlin, Germany (Hybrid)",
      postedAt: "2026-11-10T08:00:00.000Z",
      applyUrl: "https://jobs.lever.co/acme/lv-1001",
      sourceId: "lv-1001",
    });
    assert.equal((await kit.job("lv-1003", "lever")).location, "Germany (Remote)");
    // The C1 requirement sits in a `lists` section, not in the intro.
    const platform = await kit.job("lv-1002", "lever");
    assert.equal(platform.state, "filtered");
    assert.match(platform.reason ?? "", /^german: requires C1/);
  });

  test("pages with skip and limit until a page comes back short", async () => {
    const [paged] = await discoverIn("lever", "paged");
    assert.equal(paged?.found, 105);
    assert.deepEqual(kit.servers.lever.requests, [
      "/v0/postings/paged?mode=json&skip=0&limit=100",
      "/v0/postings/paged?mode=json&skip=100&limit=100",
    ]);
  });

  test("reads an EU board given as its board URL from the same API path", async () => {
    const [eu] = await discoverIn("lever", "https://jobs.eu.lever.co/acme");
    assert.deepEqual([eu?.board, eu?.found, eu?.error], ["https://jobs.eu.lever.co/acme", 3, null]);
    assert.deepEqual(kit.servers.lever.requests, ["/v0/postings/acme?mode=json&skip=0&limit=100"]);
  });
});

describe("Ashby adapter", () => {
  test("normalises listed postings with every location and skips malformed entries", async () => {
    const [acme] = await discoverIn("ashby", "acme");
    assert.deepEqual([acme?.found, acme?.error], [2, null]);
    assert.deepEqual(acme?.rejected, [
      { entry: "ab-0004", reason: "missing jobUrl" },
      { entry: "42", reason: "entry is not an object" },
    ]);
    assert.deepEqual(kit.servers.ashby.requests, ["/posting-api/job-board/acme?includeCompensation=true"]);

    assert.deepEqual(shape(await kit.job("ab-0001", "ashby")), {
      title: "AI Engineer (LLM Agents)",
      company: "acme",
      location: "Berlin; Hamburg (Hybrid)",
      postedAt: "2026-11-09T10:00:00.000Z",
      applyUrl: "https://jobs.ashbyhq.com/acme/ab-0001",
      sourceId: "ab-0001",
    });
    const london = await kit.job("ab-0003", "ashby");
    assert.equal(london.location, "London, United Kingdom (Remote)");
    assert.equal(london.reason, "location: remote role limited to London, United Kingdom (Remote), outside Germany");
    assert.equal((await kit.jobs()).has(idIn("ashby", "ab-0002")), false, "an unlisted posting is not a job");
  });
});

describe("SmartRecruiters adapter", () => {
  test("normalises postings with descriptions from the detail API and skips malformed entries", async () => {
    const [acme] = await discoverIn("smartrecruiters", "acme");
    assert.deepEqual([acme?.found, acme?.error], [3, null]);
    assert.deepEqual(acme?.rejected, [
      { entry: "744000004", reason: "missing name" },
      { entry: "null", reason: "entry is not an object" },
    ]);

    assert.deepEqual(shape(await kit.job("744000002", "smartrecruiters")), {
      title: "Machine Learning Engineer",
      company: "Acme GmbH",
      location: "Berlin, Germany (Remote)",
      postedAt: "2026-11-08T09:00:00.000Z",
      applyUrl: "https://jobs.smartrecruiters.com/AcmeGmbH/744000002-machine-learning-engineer",
      sourceId: "744000002",
    });
    // The C1 requirement is only in the detail's qualifications section.
    const werkstudent = await kit.job("744000001", "smartrecruiters");
    assert.equal(werkstudent.location, "Hamburg, Germany");
    assert.match(werkstudent.reason ?? "", /^german: requires C1/);
    // No detail (404): the listing alone, with the public posting page as apply URL.
    const munich = await kit.job("744000003", "smartrecruiters");
    assert.deepEqual([munich.location, munich.sources[0]?.applyUrl], [
      "Munich, Bavaria, Germany (Hybrid)",
      "https://jobs.smartrecruiters.com/acme/744000003",
    ]);
  });

  test("pages with offset and limit until totalFound is reached", async () => {
    const [paged] = await discoverIn("smartrecruiters", "paged");
    assert.equal(paged?.found, 105);
    const listing = kit.servers.smartrecruiters.requests.filter((r) => r.includes("?"));
    assert.deepEqual(listing, [
      "/v1/companies/paged/postings?limit=100&offset=0",
      "/v1/companies/paged/postings?limit=100&offset=100",
    ]);
  });
});

describe("Workday CXS adapter", () => {
  const ACME = "https://acme.wd3.myworkdayjobs.com/External";

  test("normalises postings with details, merges reposted requisitions and skips malformed entries", async () => {
    // The detail's hiringOrganization ("Acme SE") is not used: live tenants put legal entity codes there.
    const [acme] = await discoverIn("workday", ACME);
    assert.deepEqual([acme?.found, acme?.error], [3, null]);
    assert.deepEqual(acme?.rejected, [
      { entry: "/job/Berlin/No-Title_R0004", reason: "missing title" },
      { entry: '{"title":"No path","locationsText":"Berlin","postedOn":"Posted Today"}', reason: "missing externalPath" },
    ]);

    const id = "acme.wd3.myworkdayjobs.com/job/Munich/Working-Student-AI-Engineering_R0001";
    assert.deepEqual(shape(await kit.job(id, "workday")), {
      title: "Working Student AI Engineering (f/m/d)",
      company: "acme",
      location: "Munich (Hybrid)",
      postedAt: "2026-11-12T00:00:00.000Z",
      applyUrl: "https://acme.wd3.myworkdayjobs.com/External/job/Munich/Working-Student-AI-Engineering_R0001",
      sourceId: id,
    });
    // "2 Locations" is resolved from the detail; "Posted Yesterday" dates it.
    const backend = await kit.job("acme.wd3.myworkdayjobs.com/job/Berlin/Software-Engineer-Backend_R0002", "workday");
    assert.deepEqual([backend.company, backend.location, backend.postedAt], ["acme", "Berlin | Hamburg", "2026-11-14T00:00:00.000Z"]);
    assert.match(backend.reason ?? "", /^german: requires C1/);
    // A title the title filters drop: no detail request, the listing alone, dated from
    // "Posted 30+ Days Ago", and filtered on the title as it would be with a detail.
    const details = kit.servers.workday.log.filter((r) => r.method === "GET").map((r) => r.path);
    assert.deepEqual(details.sort(), [
      "/wday/cxs/acme/External/job/Berlin/Software-Engineer-Backend_R0002",
      "/wday/cxs/acme/External/job/Munich/Working-Student-AI-Engineering_R0001",
    ]);
    const hof = await kit.job("acme.wd3.myworkdayjobs.com/job/Hof/Data-Analyst_R0003", "workday");
    assert.deepEqual([hof.state, hof.reason], ["filtered", "title: names none of the search topics"]);
    assert.deepEqual([hof.location, hof.postedAt, hof.sources[0]?.applyUrl], [
      "Hof",
      "2026-10-16T00:00:00.000Z",
      "https://acme.wd3.myworkdayjobs.com/External/job/Hof/Data-Analyst_R0003",
    ]);
  });

  test("posts the search 20 at a time until the total is reached", async () => {
    const [paged] = await discoverIn("workday", "https://paged.wd1.myworkdayjobs.com/Careers");
    assert.equal(paged?.found, 25);
    const searches = kit.servers.workday.log.filter((r) => r.method === "POST");
    assert.deepEqual(
      searches.map((r) => [r.path, JSON.parse(r.body)]),
      [0, 20].map((offset) => ["/wday/cxs/paged/Careers/jobs", { appliedFacets: {}, limit: 20, offset, searchText: "" }]),
    );
  });

  test("reports a board that is not a Workday careers URL", async () => {
    const [bad] = await discoverIn("workday", "acme");
    assert.deepEqual([bad?.found, bad?.error], [0, "board must be a careers URL like https://{company}.wdN.myworkdayjobs.com/{site}"]);
    assert.equal(kit.servers.workday.requests.length, 0);
  });
});

// The failure cases every adapter shares, run against each system's fixture host.
// The Bundesagentur reads searches, not boards; test/bundesagentur.test.ts covers its failures.
const BOARD: Record<Exclude<System, "greenhouse" | "bundesagentur">, (name: string) => string> = {
  lever: (name) => name,
  ashby: (name) => name,
  smartrecruiters: (name) => name,
  workday: (name) => `https://${name}.wd3.myworkdayjobs.com/External`,
  personio: (name) => name,
  recruitee: (name) => name,
  join: (name) => name,
  workable: (name) => name,
  softgarden: (name) => name,
  dvinci: (name) => name,
};
const FOUND = { lever: 3, ashby: 2, smartrecruiters: 3, workday: 3, personio: 3, recruitee: 3, join: 3, workable: 4, softgarden: 3, dvinci: 3 };

// Every adapter reads through the run's limiter (ctx.limiter), so the limiter's retries,
// last refusal and bot-wall stop are checked through one GET adapter (lever) and one POST
// adapter (workday); how each adapter reports a missing board is checked for all of them.
const LIMITER_SYSTEMS = new Set<System>(["lever", "workday"]);

for (const system of SYSTEMS.filter((s) => s !== "greenhouse" && s !== "bundesagentur")) {
  const board = BOARD[system];

  describe(`${system} adapter failures`, () => {
    test("a missing board is reported as not found", async () => {
      const [missing, acme] = await discoverIn(system, board("missing"), board("acme"));
      assert.deepEqual([missing?.found, missing?.error], [0, "board not found (HTTP 404)"]);
      assert.deepEqual([acme?.found, acme?.error], [FOUND[system], null]);
    });

    if (LIMITER_SYSTEMS.has(system)) {
      test("429 and 403 are retried with backoff", async () => {
        kit.servers[system].script("acme", { status: 429 }, { status: 403 });
        const [acme] = await discoverIn(system, board("acme"));
        assert.deepEqual([acme?.found, acme?.error], [FOUND[system], null]);
        const [first, second, third] = kit.servers[system].log;
        assert.ok(first && second && third);
        // Base delay 40 ms, doubled on each attempt.
        assert.ok(second.at - first.at >= 35, `waited ${second.at - first.at} ms after the 429`);
        assert.ok(third.at - second.at >= 75, `waited ${third.at - second.at} ms after the 403`);
      });

      test("a board still refused after the last attempt is reported, and the host stays open", async () => {
        kit.servers[system].script("missing", { status: 429 }, { status: 429 }, { status: 429 });
        const [refused, acme] = await discoverIn(system, board("missing"), board("acme"));
        assert.deepEqual([refused?.found, refused?.error], [0, "HTTP 429 after 3 attempts"]);
        assert.deepEqual([acme?.found, acme?.error], [FOUND[system], null]);
      });

      test("a bot wall stops the host for the run", async () => {
        const [wall, acme] = await discoverIn(system, board("wall"), board("acme"));
        assert.equal(wall?.found, 0);
        assert.match(wall?.error ?? "", /^bot wall at 127\.0\.0\.1:\d+: /);
        assert.equal(acme?.found, 0);
        assert.match(acme?.error ?? "", /^host 127\.0\.0\.1:\d+ stopped for this run after a bot wall$/);
        assert.equal(kit.servers[system].requests.length, 1, "no request after the wall");
      });
    }
  });
}

describe("source settings", () => {
  test("a company named for the source replaces the board slug", async () => {
    await kit.startServer();
    await kit.startInDiscovery();
    await kit.discoverFrom({ system: "lever", board: "acme", company: "Acme Robotics" });
    assert.equal((await kit.job("lv-1001", "lever")).company, "Acme Robotics");
  });

  test("a recent detail is reused instead of read again", async () => {
    const detailsRead = (system: "smartrecruiters" | "workday"): number =>
      kit.servers[system].log.filter((r) => r.method === "GET" && !r.path.includes("?")).length;
    const ACME = "https://acme.wd3.myworkdayjobs.com/External";
    const read = (): Promise<BoardView[]> =>
      kit.discoverFrom({ system: "smartrecruiters", board: "acme" }, { system: "workday", board: ACME });

    await kit.startServer();
    await kit.startInDiscovery();
    await read();
    // Three SmartRecruiters details, one answering 404. Two Workday details: the third
    // posting's title (Data Analyst) fails the title filter, so its detail is not read.
    assert.deepEqual([detailsRead("smartrecruiters"), detailsRead("workday")], [3, 2]);

    // Six days later: only the details that had none (404) are asked for again.
    await kit.finishRun();
    await kit.restartAt("2026-11-21T20:00:00.000Z");
    await kit.startInDiscovery();
    const [sr, wd] = await read();
    assert.deepEqual([sr?.found, sr?.changed, wd?.found, wd?.changed], [3, 0, 3, 0]);
    assert.deepEqual([detailsRead("smartrecruiters"), detailsRead("workday")], [4, 2]);
    assert.match((await kit.job("744000001", "smartrecruiters")).reason ?? "", /^german: requires C1/, "the reused description still filters");

    // Eight days after the first read the details are read again.
    await kit.finishRun();
    await kit.restartAt("2026-11-23T20:00:00.000Z");
    await kit.startInDiscovery();
    await read();
    assert.deepEqual([detailsRead("smartrecruiters"), detailsRead("workday")], [7, 4]);
  });
});

// --- Personio, Recruitee, Join, Workable, softgarden and d.vinci ------------------------

describe("Personio XML adapter", () => {
  test("normalises positions, joins the description sections and skips malformed entries", async () => {
    const [acme] = await discoverIn("personio", "acme");
    assert.deepEqual([acme?.found, acme?.error], [3, null]);
    assert.deepEqual(acme?.rejected, [
      { entry: "2100004", reason: "missing name" },
      { entry: "Frontend Engineer without an id", reason: "missing id" },
    ]);
    assert.deepEqual(kit.servers.personio.requests, ["/tenant/acme/xml"]);

    assert.deepEqual(shape(await kit.job("2100001", "personio")), {
      title: "Werkstudent KI & Machine Learning (m/w/d)",
      company: "Acme GmbH",
      location: "Berlin; Hamburg",
      postedAt: "2026-11-10T08:00:00.000Z",
      applyUrl: "https://acme.jobs.personio.de/job/2100001",
      sourceId: "2100001",
    });
    // The C1 requirement is in the second description section.
    assert.match((await kit.job("2100002", "personio")).reason ?? "", /^german: requires C1/);
    // No subcompany: the account name stands in for the company.
    const hof = await kit.job("2100003", "personio");
    assert.deepEqual([hof.company, hof.location], ["acme", "Hof"]);
  });

  test("reports a board that cannot be an account name without a request", async () => {
    const [bad] = await discoverIn("personio", "acme gmbh/jobs");
    assert.deepEqual([bad?.found, bad?.error], [0, "board must be the account name, as in https://{account}.jobs.personio.de"]);
    assert.equal(kit.servers.personio.requests.length, 0);
  });
});

describe("Recruitee adapter", () => {
  test("normalises published offers with their requirements and drops closed and malformed ones", async () => {
    const [acme] = await discoverIn("recruitee", "acme");
    assert.deepEqual([acme?.found, acme?.error], [3, null]);
    assert.deepEqual(acme?.rejected, [
      { entry: "3100005", reason: "missing title" },
      { entry: '"oops"', reason: "entry is not an object" },
    ]);
    assert.deepEqual(kit.servers.recruitee.requests, ["/tenant/acme/api/offers/"]);

    assert.deepEqual(shape(await kit.job("3100001", "recruitee")), {
      title: "Working Student AI Engineering (m/f/d)",
      company: "Acme GmbH",
      location: "Berlin, Deutschland (Hybrid)",
      postedAt: "2026-11-09T10:00:00.000Z",
      applyUrl: "https://acme.recruitee.com/o/working-student-ai-engineering-mfd",
      sourceId: "3100001",
    });
    // The C1 requirement is in `requirements`, not in `description`.
    assert.match((await kit.job("3100002", "recruitee")).reason ?? "", /^german: requires C1/);
    // No careers_url and no published_at: the offer page and the creation date stand in.
    assert.deepEqual(shape(await kit.job("3100003", "recruitee")), {
      title: "ML Engineer",
      company: "acme",
      location: "Hamburg, Germany; Munich, Germany (Remote)",
      postedAt: "2026-11-11T12:00:00.000Z",
      applyUrl: "https://acme.recruitee.com/o/ml-engineer",
      sourceId: "3100003",
    });
    const jobs = await kit.jobs();
    assert.equal(jobs.has(idIn("recruitee", "3100004")), false, "an offer that is not published is not a job");
    assert.equal(jobs.has(idIn("recruitee", "3100006")), false, "an offer past its closing date is not a job");
  });
});

describe("Join adapter", () => {
  test("resolves the company id from its page, then normalises the jobs that are online", async () => {
    const [acme] = await discoverIn("join", "acme");
    assert.deepEqual([acme?.found, acme?.error], [3, null]);
    assert.deepEqual(acme?.rejected, [{ entry: "15000005", reason: "missing title" }]);
    assert.deepEqual(kit.servers.join.requests, ["/companies/acme", "/candidate-api/graphql"]);

    assert.deepEqual(shape(await kit.job("15000001", "join")), {
      title: "Working Student AI Engineering (m/f/d)",
      company: "Acme GmbH",
      location: "Berlin, Germany (Hybrid)",
      postedAt: "2026-11-10T08:00:00.000Z",
      applyUrl: "https://join.com/companies/acme/16900001-working-student-ai-engineering",
      sourceId: "15000001",
    });
    assert.match((await kit.job("15000002", "join")).reason ?? "", /^german: requires C1/);
    assert.equal((await kit.job("15000003", "join")).location, "Germany (Remote)");
    assert.equal((await kit.jobs()).has(idIn("join", "15000004")), false, "an archived job is not a job");
  });

  test("resolves the company id from a page that embeds it as initial state", async () => {
    // join.com serves two page versions; this one keeps the company under initialState.
    const [stateful] = await discoverIn("join", "stateful");
    assert.deepEqual([stateful?.found, stateful?.error], [1, null]);
    assert.equal((await kit.job("15200001", "join")).company, "Stateful GmbH");
  });

  test("asks for 100 jobs a page until the page count is reached", async () => {
    const [paged] = await discoverIn("join", "paged");
    assert.deepEqual([paged?.found, paged?.error], [105, null]);
    const pages = kit.servers.join.log
      .filter((r) => r.method === "POST")
      .map((r) => (JSON.parse(r.body) as { variables: { input: Record<string, unknown> } }).variables.input);
    assert.deepEqual(
      pages.map((input) => [input["companyId"], input["paginationPage"]]),
      [1, 2].map((page) => [4343, { page, pageSize: 100 }]),
    );
  });

  test("reports a page that belongs to another company without reading its jobs", async () => {
    // join.com has served another tenant's page for a slug it does not know yet.
    const [placeholder] = await discoverIn("join", "placeholder");
    assert.deepEqual([placeholder?.found, placeholder?.error], [0, "company page is for another company (greenteg)"]);
    assert.deepEqual(kit.servers.join.requests, ["/companies/placeholder"]);
  });
});

describe("Workable adapter", () => {
  test("normalises an account's jobs with every shown location and skips malformed entries", async () => {
    const [acme] = await discoverIn("workable", "acme");
    assert.deepEqual([acme?.found, acme?.error], [4, null]);
    assert.deepEqual(acme?.rejected, [
      { entry: "WK00000004", reason: "missing title" },
      { entry: "7", reason: "entry is not an object" },
    ]);
    assert.deepEqual(kit.servers.workable.requests, ["/api/v1/widget/accounts/acme?details=true"]);

    assert.deepEqual(shape(await kit.job("WK00000001", "workable")), {
      title: "Working Student Machine Learning (m/f/d)",
      company: "Acme GmbH",
      location: "Berlin, Germany",
      postedAt: "2026-11-10T00:00:00.000Z",
      applyUrl: "https://apply.workable.com/j/WK00000001",
      sourceId: "WK00000001",
    });
    // The hidden Vienna location is left out.
    const platform = await kit.job("WK00000002", "workable");
    assert.equal(platform.location, "Munich, Bavaria, Germany; Nuremberg, Bavaria, Germany");
    assert.match(platform.reason ?? "", /^german: requires C1/);
    // No url and no published_on: the short link and the creation date stand in.
    const remote = await kit.job("WK00000003", "workable");
    assert.deepEqual([remote.location, remote.postedAt, remote.sources[0]?.applyUrl], [
      "Germany (Remote)",
      "2026-11-09T00:00:00.000Z",
      "https://apply.workable.com/j/WK00000003",
    ]);
    // Workable lists a job once per location; the entries are one job in every one of them.
    assert.equal((await kit.job("WK00000005", "workable")).location, "Spain; Berlin, Germany (Remote)");
  });
});

describe("softgarden adapter", () => {
  test("normalises the job feed, leaves out placeholder address parts and drops expired and malformed entries", async () => {
    const [acme] = await discoverIn("softgarden", "acme");
    assert.deepEqual([acme?.found, acme?.error], [3, null]);
    assert.deepEqual(acme?.rejected, [
      { entry: "67000005", reason: "missing title" },
      { entry: '{"@type":"DataFeedItem","dateModified":"2026-11-09T07:17:59.000Z"}', reason: "entry has no item" },
    ]);
    assert.deepEqual(kit.servers.softgarden.requests, ["/tenant/acme/jobs.feed.json"]);

    assert.deepEqual(shape(await kit.job("67000001", "softgarden")), {
      title: "Werkstudent Softwareentwicklung KI (m/w/d)",
      company: "Acme Maschinenbau GmbH",
      location: "Bayern, Deutschland",
      postedAt: "2026-11-12T08:00:00.000Z",
      applyUrl: "https://acme.career.softgarden.de/jobs/67000001/Werkstudent-Softwareentwicklung-KI-m-w-d/",
      sourceId: "67000001",
    });
    const python = await kit.job("67000002", "softgarden");
    assert.equal(python.location, "Hamburg, Deutschland; Berlin, Deutschland");
    assert.match(python.reason ?? "", /^german: requires C1/);
    // No hiring organisation: the account name stands in. TELECOMMUTE marks it remote.
    const data = await kit.job("67000003", "softgarden");
    assert.deepEqual([data.company, data.location], ["acme", "Deutschland (Remote)"]);
    assert.equal((await kit.jobs()).has(idIn("softgarden", "67000004")), false, "a posting past validThrough is not a job");
  });

  test("an account softgarden does not know (HTTP 400) is reported as not found", async () => {
    kit.servers.softgarden.script("ghost", { status: 400 });
    const [ghost] = await discoverIn("softgarden", "ghost");
    assert.deepEqual([ghost?.found, ghost?.error], [0, "board not found (HTTP 400)"]);
  });
});

describe("d.vinci adapter", () => {
  test("normalises publications with ids scoped to the account and drops ended and malformed ones", async () => {
    const [acme] = await discoverIn("dvinci", "acme");
    assert.deepEqual([acme?.found, acme?.error], [3, null]);
    assert.deepEqual(acme?.rejected, [
      { entry: "9", reason: "missing position" },
      { entry: "null", reason: "entry is not an object" },
    ]);
    assert.deepEqual(kit.servers.dvinci.requests, ["/tenant/acme/jobPublication/list.json"]);

    // d.vinci numbers publications per account, so the account is part of the source id.
    assert.deepEqual(shape(await kit.job("acme/2", "dvinci")), {
      title: "Werkstudent KI-Entwicklung (m/w/d) - Schwerpunkt LLM",
      company: "Acme Software GmbH",
      location: "Berlin, Germany; Hamburg, Germany",
      postedAt: "2026-11-10T00:00:00.000Z",
      applyUrl: "https://acme.dvinci-hr.com/de/jobs/2/werkstudent-ki-entwicklung-mwd",
      sourceId: "acme/2",
    });
    // The C1 requirement is in `profile`; the end date is still ahead.
    assert.match((await kit.job("acme/3", "dvinci")).reason ?? "", /^german: requires C1/);
    // No location list or company: the opening's location and the account stand in. No
    // start date: no posted date, since the opening's creation date can be years
    // before a publication that is still live, and freshness then counts from first seen.
    const data = await kit.job("acme/5", "dvinci");
    assert.deepEqual([data.company, data.location, data.postedAt], ["acme", "Hof", null]);
    assert.equal((await kit.jobs()).has(idIn("dvinci", "acme/7")), false, "a publication past its end date is not a job");
  });
});
