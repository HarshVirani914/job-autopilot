# Proposing a library addition

Use `propose_provisional` when `build_application` or `check-truth` shows that the approved
library has no sentence that says what the posting asks: a new bullet angle, a reworded
claim, a company line for this letter, a German variant. It is the only way to add one. The
item is written for this application only; the pipeline classes it, and a critical one holds
the job for the user's decision in the morning review instead of sending it overnight.

1. **Source first.** Every fact in the item must trace to a field of a story card, the
   profile, or, for a fact about the company, the posting. List each in `sources`, for
   example `stories/techstaunch.yml#what_i_did`, or `JD` for the posting. A fact you cannot
   trace is not proposed: leave it out.
2. **Write it to the library's rules**: plain first half, tools in parentheses, numbers only
   as tagged, no coined names, at most one technical term for llm-eval or research items,
   natural German. Give `en` and `de`, and for a bullet its `angles` and its `story`.
3. **Mark it critical** (`critical` true) for any new number, skill, company claim, letter
   opening or German text. The pipeline already classes these itself; marking one explicitly
   only ever holds the job, never releases it.
4. Call `build_application` again so the item can be picked by the selection rules. Never
   pick it by hand.

A company line (an opening or a bridge) follows [company.md](company.md).
