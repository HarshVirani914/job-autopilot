// Personio adapter: reads an account's public XML job feed and normalises its positions.
//
// GET https://{account}.jobs.personio.de/xml needs no login and returns every
// published position in one document (<workzag-jobs>, one <position> each). The feed
// is read without `?language=`: asking for a language returns positions without the
// description sections that were written only in the account's own language. A
// position carries no URL; its page is https://{account}.jobs.personio.de/job/{id}.
// The description is each <jobDescription> section under its heading. An account
// Personio does not know answers 404 with an HTML page.

import { accountBase, boardError, normalised, type AdapterContext, type BoardResult, type NormalisedPosting } from "./posting.ts";
import { htmlToText, isoDate, joined } from "./text.ts";
import { childText, childrenOf, parseXml, type XmlElement } from "./xml.ts";

export const PERSONIO_API = "https://{board}.jobs.personio.de";

/** Reads the board's postings. A failed or partial read is reported in the result's error, not thrown. */
export async function fetchPersonioBoard(board: string, ctx: AdapterContext): Promise<BoardResult> {
  const result: BoardResult = { board, postings: [], rejected: [], error: null };
  const base = accountBase(ctx.apis.personio, board);
  const pages = accountBase(PERSONIO_API, board);
  if (base === null || pages === null) {
    result.error = "board must be the account name, as in https://{account}.jobs.personio.de";
    return result;
  }
  const res = await ctx.limiter.text(`${base}/xml`, "xml");
  if (!res.ok) {
    result.error = boardError(res);
    return result;
  }
  const root = parseXml(res.body);
  if (root?.name !== "workzag-jobs") {
    result.error = "response is not a Personio job feed";
    return result;
  }
  const seen = new Set<string>();
  childrenOf(root, "position").forEach((position, index) => {
    const posting = normalise(position, index, board, pages);
    if ("reason" in posting) {
      result.rejected.push(posting);
    } else if (!seen.has(posting.id)) {
      seen.add(posting.id);
      result.postings.push(posting);
    }
  });
  return result;
}

function normalise(position: XmlElement, index: number, board: string, pages: string): NormalisedPosting | { entry: string; reason: string } {
  const id = childText(position, "id");
  const title = childText(position, "name");
  if (id === null) return { entry: title ?? `position ${index + 1}`, reason: "missing id" };
  if (title === null) return { entry: id, reason: "missing name" };

  const more = childrenOf(childrenOf(position, "additionalOffices")[0], "office").map((o) => o.text.trim());
  const sections = childrenOf(childrenOf(position, "jobDescriptions")[0], "jobDescription").map((section) => {
    const heading = childText(section, "name");
    const body = childText(section, "value") ?? "";
    return heading ? `<h3>${heading}</h3>\n${body}` : body;
  });

  return normalised(
    "personio",
    id,
    board,
    {
      company: childText(position, "subcompany") ?? board,
      title,
      location: joined([childText(position, "office"), ...more], "; "),
      description: htmlToText(sections.join("\n")),
    },
    isoDate(childText(position, "createdAt")),
    `${pages}/job/${encodeURIComponent(id)}`,
  );
}
