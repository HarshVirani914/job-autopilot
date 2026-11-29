---
name: otium-sync-profile
description: Updates a fact in the otium profile or a story card and rebuilds the open applications so the change lands everywhere. Use when the user changes GPA, contact details, certifications, languages, logistics (location, hours, start, study end), or a project fact.
---

# Sync profile

Facts live in one place each: personal facts and logistics in `profile/personal_profile.yml`;
project and job facts in `stories/{id}.yml`, both in the user data directory (`AUTOPILOT_DATA`).
CV and letter text lives in `library/` and is never edited by a sync.

## Steps

1. Edit the fact in the profile or the story card.
2. If the fact appears in library text (a number, a status, a duration): search `library/`
   for it (`grep -rn "<old value>" library/`). Each hit is a library change: propose the new EN
   + DE wording to the user per `otium-apply`'s `references/library.md`, and save it only once
   they approve.
3. For each open application (`otium tracker list --status Drafting`), rerun
   `otium cv select`, `otium cv check-truth` and `otium cv build` on its folder
   (`applications/{app}`). Sent applications are not rebuilt.

## Output

Report: the fields changed, library items proposed or changed, open applications rebuilt, and
any truth-check failure the change caused.
