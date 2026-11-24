# Proposing a library addition

Use this when an application needs a sentence the library does not have: a new bullet
angle, a reworded claim, a company-specific letter line, a German variant.

1. **Source first.** Every fact in the new item must trace to a field of a confirmed story
   card (`stories/{id}.yml`), the profile, or — for company facts — the JD / material
   the user gave. If the fact is not there, ask the user; do not write it.
2. **Write it to the rules** in `library/README.md` (plain first half, tools in
   parentheses, numbers only as tagged, no coined names, one technical term at most for
   llm-eval / research items, natural German).
3. **Show the user** the EN and DE text, its `angles`, and its `sources`. Wait for approve /
   edit / reject.
4. **Save** the approved item in the right file (`library/bullets/{story}.yml`,
   `library/summaries.yml`, or `library/cover-letter-blocks.yml`; application-specific
   letter lines go under `custom:` with `for_app: {Company}_{Role}`) with
   `approved: true   # approved YYYY-MM-DD`.
5. Rerun `node src/cv/main.ts select` so the new item is picked by the rules, not by hand.
