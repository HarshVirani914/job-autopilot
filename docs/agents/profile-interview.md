# Profile interview

Instructions for a coding agent (Claude Code, Codex, Gemini CLI, Hermes or another)
that `job-autopilot init` starts in this repository to fill a new user's data directory.
The user is at the keyboard and answers your questions.

## Goal

Replace the example person (Alex Muster) in the user data directory with the user, so
every CV, cover letter and form answer the autopilot writes comes from the user's own
true facts. The directory and the user's CV file are named in the prompt that started
you. `examples/user-data/README.md` explains each file.

## Rules

- Facts come only from the user's CV and the user's answers. Never invent, round up or
  improve a number, a date, a title, a skill or an outcome. When a fact is unclear, ask.
- Keep each file's structure and keys exactly as the example has them; replace values,
  add or remove list entries. Do not rename keys: the CV commands read them.
- Show the user what you are about to write for each file and wait for a yes before
  writing it. The user approves every line of `library/`; nothing goes there unasked.
- Remove everything of the example person: education, experience, projects, story
  cards (`stories/*.yml`), bullets (`library/bullets/*.yml`), summaries and letter
  blocks, certifications, awards, languages and skills. Leave
  `profile/personal_profile.yml`'s `personal` and `application_details` blocks as the
  setup wizard filled them, unless the user corrects them.
- Do not touch anything outside the user data directory, and never commit it.
- Do not apply to jobs, open job sites or create accounts. This is only the interview.

## Order

1. Read the CV. Summarise what you found in a few lines and ask what is missing or
   wrong.
2. `profile/personal_profile.yml`: education, experience (each with a `story` id),
   certifications, awards, languages with their CEFR level, research, skills (every
   skill a CV may show, grouped), and `logistics`: where the user lives and would work,
   relocation, remote preference, earliest start, weekly hours for students, the end
   of study, and role types the user does not take.
3. `stories/<id>.yml`, one story card per job or project (see `stories/README.md`):
   what the user did, how, with what, and the true numbers. Ask for one number or
   outcome per story that the CV does not give, if the user has one.
4. `library/bullets/<id>.yml`: two to four approved CV bullets per story, in English
   and, if the user applies in German, in German. Each bullet must be backed by its
   story card.
5. `library/summaries.yml` and `library/cover-letter-blocks.yml`: a short summary per
   kind of role the user targets, and the letter paragraphs (opening, motivation,
   closing) in the user's own voice. Ask what kinds of roles the user wants.
6. `config/selection.yml`: one angle per kind of role (which experience, projects and
   summary it gets).
7. `answers.yml`: ask the common screening questions the example lists (work permit,
   notice period, salary, how the user heard of the job, willingness to relocate) and
   write the user's answers.
8. Check it: delete `applications/ExampleCorp_WerkstudentAI` if it is still there,
   then make a test application folder from any real posting the user gives you and
   run, from the repository root:

   ```bash
   AUTOPILOT_DATA=<the user data directory> node src/cv/main.ts fit applications/<folder>
   ```

   Fix what it reports, then tell the user to run `job-autopilot doctor`.
