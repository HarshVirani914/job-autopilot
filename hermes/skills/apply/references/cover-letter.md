# Cover letters

the `select` command assembles the letter from `library/cover-letter-blocks.yml`. These rules
explain the shape; the `check-truth` command enforces the checkable ones.

## Shape

- **250–400 words, one A4 page, flat prose** in both languages: no headings, no bold lead-ins.
- **Opening (company layer, when approved):** their problem or goal in their own words →
  what this role changes → the user's through-line. Without website material, the role's
  purpose from the JD plus honest curiosity to understand it and contribute. See
  [company.md](company.md).
- **Story paragraphs:** the story that best matches the main must-have, then one
  supporting story (two when there is no opening). Each states the experience plainly,
  gives its outcome, and may end with one **bridge**: their principle → their matching fact.
- **Adaptability (only when a must-have is not on the CV):** one or two sentences with
  evidence of learning fast. It never names the missing skill.
- **Logistics paragraph, always:** where the user works from (remote / commute / relocate,
  chosen from the JD city and `profile.logistics`), the start date (computed from the send
  date), hours per week, availability until about May 2027 and openness to full-time, and
  the approved work-permit sentence. The permit text itself is never quoted.
- **Closing line**, then the template's "Mit freundlichen Grüßen" / "Kind regards,".

## Language

- **German:** Sie-form, natural German (the library text already is). The subject line
  names the role ("Bewerbung als …"), so the letter never opens with
  "Hiermit bewerbe ich mich".
- **English:** plain and direct.
- **Salutation:** the contact person when known (`contact` in the JD front matter),
  otherwise "Sehr geehrte Damen und Herren," / "Dear Sir or Madam,".

## Content limits

- **Strengths first, no gap framing.** Requirements are not confessed: no "although I
  have not…", "lack of", „obwohl ich noch keine…", „fehlende Erfahrung“ (check-truth
  fails on these). A missing must-have is left out; the adaptability sentence gives the
  reader a sense of how the user learns. `learn-once` only when the user asks. Never an analogy
  ("similar to n8n", "dieselbe Logik wie …").
- Company facts come only from `company.md` (pages read, with URLs), the JD, or sources
  the user provides. Company lines are library additions under `company:` with `for_app`,
  `sources`, approved before use; check-truth rejects a line used in another application.
- Thesis-seeking intent appears only for thesis positions (which the fit gate normally skips).

## DIN 5008 notes (German letters)

The template owns the sender block, recipient block, "Ort, Datum" line, and bold subject
line, in DIN 5008 order. Supply `recipient.org`, optional `recipient.team` / `address`,
the confirmed `date`, and `subject` with the Kennziffer when the JD gives one.
`meta.signature_block: true` only for a conservative Mittelstand or public-sector employer.
