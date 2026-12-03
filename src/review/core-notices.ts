// The core's news as chat messages: the same words, links and channels as the current
// pipeline's. Owns that translation; what is worth telling is the core's, and silent mode the
// notifier's it is given.

import type { CoreNotice, NoticeJob, Notify } from "../core/core.ts";
import { announceRunEnd, chatNeedsYou, type ChatLinks, type ChatNotifier } from "./notify.ts";

/** A teller for the core that posts every notice to `notifier`. */
export function announceCore(notifier: ChatNotifier, links: ChatLinks): Notify {
  const needsYou = chatNeedsYou(notifier, links);
  return (notice: CoreNotice) => {
    switch (notice.kind) {
      case "needs_you":
        return needsYou({ ...notice, kind: "flagged" });
      case "approval":
        return approvals(notifier, links, notice.jobs);
      case "run_stopped":
        return announceRunEnd(notifier, links, {
          dryRun: notice.dryRun,
          applyOnly: false,
          status: "stopped",
          stopReason: notice.reason,
          counts: { submitted: notice.counts.applied, needsYou: notice.counts.needsYou, queued: notice.counts.waiting },
        });
      case "run_paused":
        return notifier.post(`Run paused: ${notice.reason}\nReview: ${links.review}\n`, { title: "Run paused", message: notice.reason, jobId: null });
    }
  };
}

// Not the current pipeline's wording: the core has no Apply now, an approved job just goes on.
function approvals(notifier: ChatNotifier, links: ChatLinks, jobs: NoticeJob[]): void {
  const name = (j: NoticeJob): string => `${j.company}, ${j.title}`;
  const head = jobs.length === 1 ? "A job waits for your approval." : `${jobs.length} jobs wait for your approval.`;
  const lines = [head, ...jobs.map((j) => `- ${name(j)}: ${j.reason}`), `Approve or skip them in the dashboard: ${links.review}#needs-you`];
  const [first] = jobs;
  notifier.post(`${lines.join("\n")}\n`, {
    title: first && jobs.length === 1 ? name(first) : head,
    message: first && jobs.length === 1 ? `Waits for your approval: ${first.reason}` : jobs.map(name).join("; "),
    jobId: first && jobs.length === 1 ? first.jobId : null,
  });
}
