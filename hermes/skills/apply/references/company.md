# The letter's company layer

The aim is for the reader to feel that the user understood **their** situation and already
works the way they do, without flattering them, listing their values, or confessing gaps.

You have the posting and nothing else about the company: no website is read while tailoring.
So the company layer rests on the posting alone (`basis` jd): write what the role is for as
the company's likely goal ("they want campaign data in one place so the team can decide
faster") and do not invent a single company fact. A company line is a library addition made
with `propose_provisional` (see [library.md](library.md)): `kind` `letter-company`, `sources` `JD`, and it is
critical, so the job is held for the user's decision.

When the posting says too little to write an opening honestly, propose none: the letter
then opens with the story paragraphs, which is a good letter.

## What to propose

One opening and at most two bridges per letter. More reads like their posting read back to them.

**Opening** (`place` opening, 2 to 3 sentences): the role's purpose, generalised from its
tasks → honest curiosity to understand their setup and contribute. No pretend knowledge.
> Ihre Stelle verbindet Datenpipelines, Cloud und KI-Agenten, damit Ihr Team schneller zu
> belastbaren Zahlen kommt. Mich interessiert, wie Sie diese Daten heute zusammenführen,
> und ich möchte von Anfang an daran mitarbeiten, das verlässlicher zu machen.

**Bridge** (`place` after_story, `after` the story id, one sentence ending a story
paragraph): a principle the posting itself states, in its words → the matching fact from
that story. The fact must already be in the story's library text or card.
> Ihr Ansatz „Human-Led AI“ entspricht der Art, wie ich dieses System gebaut habe: Die KI
> liest aus, gerechnet wird im Code, und unsichere Felder prüft ein Mensch.

## Rules

- Never list their values; the stories show them.
- No compliments ("innovative", "renowned", „spannendes Unternehmen“), no "I admire".
- Every company fact is in the posting; a number in a company line must appear in the
  posting (check-truth enforces this).
- No gap framing; see [cover-letter.md](cover-letter.md).
