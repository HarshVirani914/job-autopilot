// Provisional decisions: what the user decided about a queued item before it was applied.
// RunStore delegates here.

import { type ProvisionalDecision } from "./types.ts";
import type { StoreCore } from "./core.ts";

/** The user's decisions on provisional library items. */
export class ProvisionalStore {
  readonly core: StoreCore;

  constructor(core: StoreCore) {
    this.core = core;
  }

  addProvisionalDecision(
    d: Omit<ProvisionalDecision, "at">,
  ): ProvisionalDecision {
    const at = this.core.timestamp();
    this.core.db
      .prepare(
        "INSERT INTO provisional_decisions (item_id, decision, edited, ok, output, at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(d.itemId, d.decision, d.edited ? 1 : 0, d.ok ? 1 : 0, d.output, at);
    return { ...d, at };
  }

  /** Every provisional decision, newest first. */
  provisionalDecisions(): ProvisionalDecision[] {
    const rows = this.core.db
      .prepare("SELECT * FROM provisional_decisions ORDER BY seq DESC")
      .all() as unknown as {
      item_id: string;
      decision: string;
      edited: number;
      ok: number;
      output: string;
      at: string;
    }[];
    return rows.map((r) => ({
      itemId: r.item_id,
      decision: r.decision === "reject" ? "reject" : "approve",
      edited: r.edited === 1,
      ok: r.ok === 1,
      output: r.output,
      at: r.at,
    }));
  }
}