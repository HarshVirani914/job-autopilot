// Library and answers: what the agent wrote or asked that waits for the user. Provisional text
// to approve into the library, drafted jobs the overnight gate held, and questions to answer
// once in answers.yml.

import { AnswersPage } from "@/morning/answers"
import { ProvisionalPage } from "@/morning/provisional"
import { QueuedPage } from "@/morning/queued"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"

export function LibraryPage({ tab }: { tab?: string }) {
  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold">Library and answers</h1>
        <p className="max-w-prose text-sm text-muted-foreground">
          The agent only writes from facts you approved. What it needed and did not have waits here: new text for your library, jobs held for your approval, and questions to answer once.
        </p>
      </header>
      <Tabs defaultValue={tab && ["queued", "provisional", "answers"].includes(tab) ? tab : "queued"}>
        <TabsList>
          <TabsTrigger value="queued">Jobs to approve</TabsTrigger>
          <TabsTrigger value="provisional">New library text</TabsTrigger>
          <TabsTrigger value="answers">Answers</TabsTrigger>
        </TabsList>
        <TabsContent value="queued" className="mt-4 max-w-4xl">
          <QueuedPage />
        </TabsContent>
        <TabsContent value="provisional" className="mt-4 max-w-4xl">
          <ProvisionalPage />
        </TabsContent>
        <TabsContent value="answers" className="mt-4 max-w-4xl">
          <AnswersPage />
        </TabsContent>
      </Tabs>
    </div>
  )
}
