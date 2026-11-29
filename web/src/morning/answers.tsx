// Answers: unanswered screening questions and the user's saved answers.

import { useState } from "react"
import { CheckIcon, MessageSquareTextIcon, OctagonXIcon } from "lucide-react"
import { morning, type AnswersView } from "@/api"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { useLoad, useAction, NoticeAlert, LoadState, Nothing, name } from "@/morning/shared"

export function AnswersPage() {
  const { data, error, reload } = useLoad<AnswersView>(morning.answers)
  const { busy, notice, run } = useAction(reload)
  return (
    <div className="flex flex-col gap-6">
      <NoticeAlert notice={notice} />
      <LoadState error={error} loading={data === null} />
      {data?.error ? (
        <Alert variant="destructive">
          <OctagonXIcon />
          <AlertTitle>answers.yml cannot be read</AlertTitle>
          <AlertDescription>{data.error}</AlertDescription>
        </Alert>
      ) : null}
      {data && data.pending.length === 0 ? (
        <Nothing icon={MessageSquareTextIcon} title="No open questions" text="Screening questions a flagged job asked and answers.yml does not answer appear here, to answer once." />
      ) : null}
      {data?.pending.map((p) => (
        <AnswerCard
          key={p.question}
          question={p.question}
          jobs={p.jobs.map((j) => name(j)).join("; ")}
          entries={data.entries.map((e) => e.id)}
          busy={busy === `answer:${p.question}`}
          disabled={busy !== null}
          onSave={(answer, id) =>
            void run(`answer:${p.question}`, async () => {
              const res = await morning.saveAnswer({ question: p.question, answer, ...(id ? { id } : {}) })
              return {
                tone: "info",
                title: "Saved to answers.yml",
                text: res.created ? `New entry ${res.id}. The next lookup uses it.` : `Added as a wording of ${res.id}.`,
              }
            })
          }
        />
      ))}
      {data ? (
        <p className="text-sm text-muted-foreground">
          {data.entries.length} approved answers in {data.path}.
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
            <Input id={`id-${props.question}`} value={id} onChange={(e) => setId(e.target.value)} list="answer-ids" />
            <FieldDescription>
              {known ? "Saved as another wording of this entry, with its answer." : "Leave empty for a new entry named after the question."}
            </FieldDescription>
            <datalist id="answer-ids">
              {props.entries.map((e) => (
                <option key={e} value={e} />
              ))}
            </datalist>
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
