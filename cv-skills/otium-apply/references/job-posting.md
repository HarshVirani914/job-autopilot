# job_posting.md format

The file is YAML front matter (read by `otium cv fit` and `otium cv select`) followed by the
JD text verbatim. `otium cv fit` validates the front matter; its error message names any
missing or invalid field.

```yaml
---
company: "AdKochMarketing GmbH"          # legal name as in the JD
role: "Werkstudent AI & Automation (m/w/d)"   # exact title
url: "https://…"                         # optional
company_website: "https://…"             # optional, from the user (Step 1); feeds company.md
job_id: "193946"                         # optional (Kennziffer / Job-ID)
city: "Hamburg"                          # where the work happens; "" if fully remote
work_mode: on-site                       # on-site | hybrid | remote | unknown
role_type: werkstudent                   # werkstudent | internship | thesis | full-time | part-time | freelance | unknown
internship_kind: either                  # internships only: mandatory | voluntary | either | unknown
hours_per_week: 20                       # null if not stated
start: asap                              # "YYYY-MM-DD", "asap", or null
duration_months: 12                      # null if not stated / open-ended
german_required: fluent                  # none | A2 | B1 | B2 | C1 | C2 | fluent | native | unknown
english_required: B2                     # same scale
cv_lang: de                              # the user's answer in Step 1
cover_letter: true                       # the user's answer in Step 1
send_date: "2026-09-22"                  # the user's answer in Step 1 (printed on the letter)
start_date: "2026-11-01"                 # the user's answer in Step 1 (CV availability + letter)
posting_language: de                     # language the JD is written in: de | en
address: "Spaldingstraße 218, 20097 Hamburg"   # optional: company address for the letter, only as given in the JD
must_haves:                              # one requirement per item, JD's own words
  - "Erste Erfahrung mit n8n, Make oder Zapier"
nice_to_haves:
  - "Programmiererfahrung"
responsibilities:
  - "Automationen mit n8n, Make oder Zapier aufbauen"
screener:
  who: "HR generalist at a recruiting agency"   # who most likely reads it first
  worries:                                      # what that reader would reject on
    - "Can this person use n8n on day one?"
    - "Will they actually be in Hamburg?"
contact:                                 # null when no contact person is named
  name: "Anna Müller"
  last_name: "Müller"
  gender: f                              # f | m | null (null -> "Guten Tag Anna Müller," / "Dear Anna Müller,")
---
```

## Filling it in

- **Must-haves vs nice-to-haves:** "Anforderungen / Requirements / Your profile / Das bringst
  du mit" are must-haves; "wünschenswert / von Vorteil / nice to have / plus" are
  nice-to-haves. Keep "A, B oder C" in one item: the fit gate treats it as any-of.
- **german_required:** "fließend / verhandlungssicher / sehr gute Deutschkenntnisse" →
  `fluent`; "gute Deutschkenntnisse" → `B2`; an English-only posting with no German
  mentioned → `none`.
- **role_type:** "Abschlussarbeit / Masterarbeit" → `thesis`; "Praktikum / Pflichtpraktikum" →
  `internship`; "Werkstudent" → `werkstudent`.
- **internship_kind** (internships only): the posting takes only a Pflichtpraktikum /
  mandatory internship ("nur Pflichtpraktikum", "im Rahmen eines Pflichtpraktikums",
  "Pflichtpraktikum laut Studienordnung") → `mandatory`; only a voluntary one
  ("freiwilliges Praktikum") → `voluntary`; both, or "Pflicht- oder freiwilliges
  Praktikum" → `either`; not said → `unknown`. the fit gate marks a `mandatory`-only
  posting not compatible when the profile says the user's degree requires no internship.
- **work_mode:** stated → use it. Only an office address, and no word about remote or
  hybrid → `on-site`, with a `#` comment saying so. Nothing at all → `unknown`, and go on: the user
  is suitable for any work mode, so the city alone picks the letter's logistics line.
- **Unstated German level in a German posting:** `german_required: unknown` +
  `posting_language: de`; the fit gate flags it as a risk.
- **JD in German, summary in English:** copy must-haves from the original posting when you
  have it; the source language does not change the CV language.
- **Soft skills** ("strukturiertes Denken", "hands-on") go in `must_haves` only when listed
  as a requirement; the fit gate marks them "needs judgement" and you cite a story.
- **screener:** judge from company size and type. A marketing or recruiting agency is
  screened by HR with no technical background; an AI startup often by a founder or tech
  lead. List 2–3 concrete worries that reader would have about *this* candidate
  (location, start, a named must-have, German level, duration).
