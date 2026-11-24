# Company picture and the letter's company layer

The aim is for the reader to feel that the user understood **their** situation and already
works the way they do, without flattering them, listing their values, or confessing gaps.
This method comes from the xeomed interview prep (Oct 2026), where it worked well.

## 1. Build `applications/{app}/company.md` (Step 2b)

**With a website** (the user gave `company_website`): read the career page, about page,
service pages, and two or three of their own articles or case studies. The articles
matter most, because they show the problem the role is hired to solve.

**Without a website** (or nothing useful on it): use the JD alone. Write what the role
is for as the company's likely goal ("they want campaign data in one place so the team
can decide faster"), mark it `basis: jd`, and do not invent company facts.

File shape, in this order:

```markdown
# {Company}: company picture ({date read})
basis: website | jd
Sources: {URLs read today, or "JD only"}

## Why this role exists
Their problem or goal in their own words (quote ≤ 1 line + URL). One paragraph.

## Their language
Mission, principles, values, slogans they repeat (exact wording + URL). These are the
words a bridge may borrow, at most one per bridge.

## Through-line
One trait of the user's that mirrors their promise (e.g. "Verlässliche KI" ↔ "Human-Led AI,
compliant und messbar wirksam"). It must already be true across their story cards.

## Values → stories (internal, never listed in the letter)
| Their value / principle | Story that shows it | Story field |

## Reader's worries → facts
From `screener.worries` in job_posting.md: worry → the fact or paragraph that answers it.

## Not verified, don't quote
Anything from old notes, third-party sites, or memory that was not on a page read today.
```

## 2. Turn it into library items (Step 5, the user approves)

Save under `company:` in `library/cover-letter-blocks.yml`:

```yaml
- id: company-{app-slug}-opening
  for_app: {Company}_{Role}
  place: opening            # first paragraph
  basis: website            # or jd
  sources: ["https://…/insights/…", "JD"]
  en: >- …
  de: >- …
  approved: true   # approved YYYY-MM-DD
- id: company-{app-slug}-bridge-{story}
  for_app: {Company}_{Role}
  place: after_story        # appended to that story's paragraph
  after: {story}              # story id
  sources: ["https://…/karriere"]
  en: >- …
  de: >- …
  approved: true   # approved YYYY-MM-DD
```

**Opening, website basis** (2–3 sentences): their problem or goal, cited plainly (no
gushing) → what this role changes → the user wants to do exactly that.
> In Ihrem Beitrag zur Performance-Messung beschreiben Sie, dass Reporting oft Aktivitäten
> dokumentiert, aber keine Grundlage für Entscheidungen liefert. Ein Data Warehouse mit
> sauberen Pipelines ändert das, und genau daran möchte ich bei Ihnen mitarbeiten.

**Opening, JD basis** (2–3 sentences): the role's purpose generalised from the tasks →
honest curiosity to understand their setup and contribute. No pretend knowledge.
> Ihre Stelle verbindet Datenpipelines, Cloud und KI-Agenten, damit Ihr Team schneller zu
> belastbaren Zahlen kommt. Mich interessiert, wie Sie diese Daten heute zusammenführen,
> und ich möchte von Anfang an daran mitarbeiten, das verlässlicher zu machen.

**Bridge** (one sentence, ends a story paragraph): their principle, in their words → the
matching fact from that story. The fact must already be in the story's library text or
card.
> Ihr Ansatz „Human-Led AI“ entspricht der Art, wie ich dieses System gebaut habe: Die KI
> liest aus, gerechnet wird im Code, und unsichere Felder prüft ein Mensch.

## Rules

- 1 opening + 1–2 bridges per letter. More reads like their website read back to them.
- Never list their values; the stories show them (the table stays in `company.md`).
- No compliments ("innovative", "renowned", „spannendes Unternehmen“), no "I admire".
- Never mention the interviewers or anything from LinkedIn in a letter.
- Every company fact has a URL from today's reading, or "JD". Numbers in a company line
  must appear in `company.md` or the JD (check-truth enforces this).
- No gap framing; see [cover-letter.md](cover-letter.md).
- After an interview, the same method works for follow-up emails: a researched idea on a
  problem they mentioned, hedged („vielleicht habt ihr das schon geprüft“).
