// The order jobs are preferred in. Owns the ranking only; selection decides how many.

/** Jobs by rank: score, then newest posted date, then id. */
export function rankJobs<J extends { score: number | null; postedAt: string | null; id: string }>(jobs: J[]): J[] {
  return [...jobs].sort(
    (a, b) => (b.score ?? -1) - (a.score ?? -1) || (b.postedAt ?? "").localeCompare(a.postedAt ?? "") || a.id.localeCompare(b.id),
  );
}
