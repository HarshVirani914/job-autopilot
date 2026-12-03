// Answers: unanswered screening questions and the user's saved answers.

import { SuggestInput } from "@/components/suggest-input"
import { useState } from "react"
import { CheckIcon, MessageSquareTextIcon } from "lucide-react"
import { core, type Answers } from "@/core/api"
import { PageHeader } from "@/components/frame"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { useLoad, useAction, NoticeAlert, LoadState, Nothing } from "@/components/shared"

export function Answers() {
  return (
    <div className="flex max-w-4xl flex-col gap-5">
      <PageHeader title="Answers">Questions the application forms asked that your answers do not cover. Answer once and every later run uses it.</PageHeader>
      <AnswersPage />
    </div>
  )
}

function AnswersPage() {
  const { data, error, reload } = useLoad<Answers>(core.answers)
  const { busy, notice, run } = useAction(reload)
  return (
    <div className="flex flex-col gap-6">
      <NoticeAlert notice={notice} />
      <LoadState error={error} loading={data === null} />
      {data && data.pending.length === 0 ? (
        <Nothing icon={MessageSquareTextIcon} title="No open questions" text="Screening questions a flagged job asked and answers.yml does not answer appear here, to answer once." />
      ) : null}
      {data?.pending.map((p) => (
        <AnswerCard
          key={p.question}
          question={p.question}
          jobs={p.jobs.join(", ")}
          entries={data.answers.map((e) => e.id)}
          busy={busy === `answer:${p.question}`}
          disabled={busy !== null}
          onSave={(answer, id) =>
            void run(`answer:${p.question}`, async () => {
              const res = await core.saveAnswer(p.question, answer, id)
              return {
                tone: "info",
                title: "Saved to answers.yml",
                text: `${res.created ? `New entry ${res.id}.` : `Added as a wording of ${res.id}.`} Hand the waiting job back in Needs you.`,
              }
            })
          }
        />
      ))}
      {data ? (
        <p className="text-sm text-muted-foreground">
          {data.answers.length} approved answers in answers.yml.
        </p>
      ) : null}
    </div>
  )
}

function AnswerCard(props: {
  question: string
  jobs: string
  entries: string[]
  busy: boolean
  disabled: boolean
  onSave: (answer: string, id: string) => void
}) {
  const [answer, setAnswer] = useState("")
  const [id, setId] = useState("")
  const known = id.trim() !== "" && props.entries.includes(id.trim())
  return (
    <Card>
      <CardHeader>
        <CardTitle>{props.question}</CardTitle>
        <CardDescription>Asked by {props.jobs}</CardDescription>
      </CardHeader>
      <CardContent>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor={`a-${props.question}`}>Your answer</FieldLabel>
            <Textarea id={`a-${props.question}`} value={answer} onChange={(e) => setAnswer(e.target.value)} disabled={known} />
          </Field>
          <Field>
            <FieldLabel htmlFor={`id-${props.question}`}>Entry id (optional)</FieldLabel>
            <SuggestInput id={`id-${props.question}`} value={id} onChange={setId} suggestions={props.entries} />
            <FieldDescription>
              {known ? "Saved as another wording of this entry, with its answer." : "Leave empty for a new entry named after the question."}
            </FieldDescription>
          </Field>
        </FieldGroup>
      </CardContent>
      <CardFooter className="justify-end">
        <Button disabled={props.disabled || (!known && answer.trim() === "")} onClick={() => props.onSave(answer, id.trim())}>
          {props.busy ? <Spinner data-icon="inline-start" /> : <CheckIcon data-icon="inline-start" />}
          Save to answers.yml
        </Button>
      </CardFooter>
    </Card>
  )
}
