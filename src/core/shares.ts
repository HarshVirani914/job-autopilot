// How a batch is divided between the kinds of source: which kind a source is, how many slots
// each kind's share comes to and the country presets of the shares. Owns that arithmetic;
// selection decides which jobs fill the slots, and the numbers are settings.

import { z } from "zod";

import type { PostingSource } from "../discovery/posting.ts";
import { SHARE_KINDS, type SearchConfig, type ShareKind } from "../discovery/search.ts";
import { SITES } from "../pacing/config.ts";
import { Refusal } from "./refusal.ts";

/** The shares a country starts from; every one stays editable. */
export const PRESETS = { germany: { portals: 70, agency: 20, company_boards: 10 } } as const satisfies Record<string, Record<ShareKind, number>>;

export const shareShape = z.strictObject({
  kind: z.enum(SHARE_KINDS),
  share: z.number(),
  /** The most fresh postings a run takes from this kind; null is no limit. */
  budget: z.number().nullable(),
});

const share = z.number().int().min(0).max(100).optional();
const budget = z.number().int().min(1).max(100_000).nullable().optional();

export const sharesInput = {
  preset: z.enum(["germany"]).optional().describe("Takes the shares of a country and removes the budgets; shares and budgets given with it win."),
  shares: z.strictObject({ portals: share, agency: share, company_boards: share }).optional().describe("The share of the batch of each kind of source."),
  budgets: z.strictObject({ portals: budget, agency: budget, company_boards: budget }).optional().describe("The most fresh postings a run takes from each kind; null removes the limit."),
};

/** The settings change that `set_shares` asks for; refused when it names nothing. */
export function sharesEdit(input: { preset?: keyof typeof PRESETS | undefined; shares?: Partial<Record<ShareKind, number | undefined>> | undefined; budgets?: Partial<Record<ShareKind, number | null | undefined>> | undefined }): { set: Record<string, unknown>; reset: string[] } {
  const values = new Map<string, number | null>();
  if (input.preset) for (const kind of SHARE_KINDS) values.set(`search.shares.${kind}`, PRESETS[input.preset][kind]).set(`search.budgets.${kind}`, null);
  for (const kind of SHARE_KINDS) {
    const wanted = input.shares?.[kind];
    if (wanted !== undefined) values.set(`search.shares.${kind}`, wanted);
    const limit = input.budgets?.[kind];
    if (limit !== undefined) values.set(`search.budgets.${kind}`, limit);
  }
  if (values.size === 0) throw new Refusal("Name a preset, a share or a budget.");
  return {
    set: Object.fromEntries([...values].filter(([, v]) => v !== null)),
    reset: [...values].filter(([, v]) => v === null).map(([key]) => key),
  };
}

export const sharesOf = (search: SearchConfig): z.infer<typeof shareShape>[] => SHARE_KINDS.map((kind) => ({ kind, share: search.shares[kind], budget: search.budgets[kind] }));

export const kindOf = (source: PostingSource): ShareKind => ((SITES as readonly string[]).includes(source) ? "portals" : source === "bundesagentur" ? "agency" : "company_boards");

/**
 * The slots each kind has in a batch. Only the kinds a run reads divide it, in proportion to
 * their shares; slots that do not divide evenly go to the largest remainders.
 */
export function quotas(batch: number, shares: Record<ShareKind, number>, present: ReadonlySet<ShareKind>): Map<ShareKind, number> {
  const kinds = SHARE_KINDS.filter((k) => present.has(k));
  const total = kinds.reduce((n, k) => n + shares[k], 0);
  const exact = new Map(kinds.map((k) => [k, total === 0 ? 0 : (batch * shares[k]) / total]));
  const slots = new Map(kinds.map((k) => [k, Math.floor(exact.get(k) as number)]));
  let spare = total === 0 ? 0 : batch - [...slots.values()].reduce((a, b) => a + b, 0);
  const remainder = (k: ShareKind): number => (exact.get(k) as number) % 1;
  for (const k of [...kinds].sort((a, b) => remainder(b) - remainder(a))) {
    if (spare-- <= 0) break;
    slots.set(k, (slots.get(k) as number) + 1);
  }
  return slots;
}
