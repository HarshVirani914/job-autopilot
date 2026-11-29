// Classified mail replies: one row per reply, tied to an application when one matched.
// RunStore delegates its reply methods here.

import type { StoreCore } from "./core.ts";
import { type ReplyRow, toReply } from "./rows.ts";
import type { Reply, ReplyTracker } from "./types.ts";

/** Classified employer replies. */
export class ReplyStore {
  readonly core: StoreCore;

  constructor(core: StoreCore) {
    this.core = core;
  }

  hasReply(id: string): boolean {
    return (
      this.core.db.prepare("SELECT 1 FROM replies WHERE id = ?").get(id) !==
      undefined
    );
  }

  /** Records a classified reply once; a reply with the same id is left as it was. */
  addReply(reply: Omit<Reply, "at">): Reply {
    const at = this.core.timestamp();
    this.core.db
      .prepare(
        `INSERT OR IGNORE INTO replies (id, received_at, sender, class, run_id, job_id, company, role, needs_review, tracker, screenshot_deleted, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        reply.id,
        reply.receivedAt,
        reply.from,
        reply.class,
        reply.runId,
        reply.jobId,
        reply.company,
        reply.role,
        reply.needsReview ? 1 : 0,
        JSON.stringify(reply.tracker),
        reply.screenshotDeleted ? 1 : 0,
        at,
      );
    return this.#mustGet(reply.id);
  }

  setReplyTracker(id: string, tracker: ReplyTracker): Reply {
    this.core.db
      .prepare("UPDATE replies SET tracker = ? WHERE id = ?")
      .run(JSON.stringify(tracker), id);
    return this.#mustGet(id);
  }

  /** Ties a reply read earlier, which matched no application then, to one. */
  setReplyApplication(
    id: string,
    app: { runId: string; jobId: string; company: string; role: string },
  ): Reply {
    this.core.db
      .prepare(
        "UPDATE replies SET run_id = ?, job_id = ?, company = ?, role = ?, needs_review = 0 WHERE id = ?",
      )
      .run(app.runId, app.jobId, app.company, app.role, id);
    return this.#mustGet(id);
  }

  /** Every reply read so far, newest first. */
  all(): Reply[] {
    return (
      this.core.db
        .prepare("SELECT * FROM replies ORDER BY received_at DESC, id")
        .all() as unknown as ReplyRow[]
    ).map(toReply);
  }

  #mustGet(id: string): Reply {
    const row = this.core.db
      .prepare("SELECT * FROM replies WHERE id = ?")
      .get(id) as ReplyRow | undefined;
    if (!row) throw new Error(`Reply ${id} vanished from the store.`);
    return toReply(row);
  }
}