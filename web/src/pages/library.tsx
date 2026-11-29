// Your facts: what the agent wrote or asked that waits for the user. One screen each: jobs the
// overnight gate held for approval, new library text to approve, and answers to give once.

import { AnswersPage } from "@/morning/answers"
import { ProvisionalPage } from "@/morning/provisional"
import { QueuedPage } from "@/morning/queued"
import { PageHeader } from "@/components/frame"

const PAGES: Record<string, { title: string; about: string; Body: () => React.JSX.Element }> = {
  queued: {
    title: "Held for approval",
    about: "Jobs the agent drafted but held back until you say yes. Approve one and the next run applies to it.",
    Body: QueuedPage,
  },
  provisional: {
    title: "New library text",
    about: "The agent only writes from facts you approved. Text it needed and did not have waits here until you approve it into your library.",
    Body: ProvisionalPage,
  },
  answers: {
    title: "Answers",
    about: "Questions the application forms asked that your answers do not cover. Answer once and every later night uses it.",
    Body: AnswersPage,
  },
}

export function LibraryPage({ tab }: { tab?: string }) {
  const page = PAGES[tab ?? "queued"] ?? PAGES["queued"]!
  return (
    <div className="flex max-w-4xl flex-col gap-5">
      <PageHeader title={page.title}>{page.about}</PageHeader>
      <page.Body />
    </div>
  )
}
