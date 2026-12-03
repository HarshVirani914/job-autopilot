// Reads what an employer's reply says: a confirmation, a rejection, an
// interview invite or something else. Plain rules over the subject and text in English
// and German, no model: the result decides a tracker status, so it must be repeatable
// and explainable. When a mail reads as a rejection and an invite at once it is `other`
// and flagged; a sentence that only promises an invite ("if we think you fit, we will
// invite you") is not an invite.

/** What a reply can be read as. */
export const REPLY_CLASSES = ["confirmation", "rejection", "interview-invite", "other"] as const;
export type ReplyClass = (typeof REPLY_CLASSES)[number];

export interface Classified {
  class: ReplyClass;
  /** The mail reads as a rejection and an invite at once; class is `other`. */
  conflict: boolean;
}

const REJECTION = [
  /unfortunately,? (we|after|your|at this|the)/,
  /regret to (inform|tell|let)/,
  /sorry to (inform|tell|let)/,
  /not (be )?(moving|going|proceeding) forward/,
  /will not be (moving|proceeding|continuing)/,
  /decided (to (move|proceed|go) (forward )?with|on|to pursue) (other|another|different)/,
  /other candidates/,
  /not (been )?selected/,
  /unsuccessful/,
  /not (be )?(able )?to (offer|consider) you/,
  /leider (müssen|können|haben|werden|konnten|ist|wurde|sind)/,
  /\babsage\b/,
  /bedauern/,
  /nicht (weiter )?berücksichtig/,
  /nicht in die engere wahl/,
  /(anderen|andere) (bewerber|kandidat)/,
  /nicht weiterverfolgen/,
];

const INTERVIEW = [
  /(invite|invitation|inviting) (you )?(to|for) (an? |your |the )?(\w+ )?(interview|call|conversation|meeting|chat|screening)/,
  /interview invitation/,
  /(like|love|happy|pleased|glad) to (invite|meet|speak|talk|chat)/,
  /schedule (an?|your|the) (\w+ )?(interview|call|conversation|meeting|chat)/,
  /(book|select|pick|choose) (a|an|your|the) (time|slot|date|appointment)/,
  /(propose|suggest) (a )?(few )?(time|slot|date)/,
  /einladung (zum|zu einem|zu einer) (\w+ ?)?(gespräch|interview|vorstellung)/,
  /vorstellungsgespräch/,
  /kennenlerngespräch/,
  /telefoninterview/,
  /(laden|würden) (sie|dich|wir sie|wir dich) .{0,40}(ein|einladen)/,
  /termin(e|vorschläge)? für (ein|das|ein erstes) (gespräch|interview)/,
];

/** A sentence that only says what might happen is not an invite. */
const CONDITIONAL = /\b(if|should|may|might|once|in case|whether|falls|wenn|sollte|sollten|eventuell|gegebenenfalls|ggf)\b/;

const CONFIRMATION = [
  /(received|got) your (job )?application/,
  /we('ve| have)? received/,
  /thank(s| you) for (applying|your application|your interest|submitting|taking the time)/,
  /application (has been |was |is )?(successfully )?(received|submitted|sent)/,
  /eingang ihrer bewerbung/,
  /bewerbung (ist )?(bei uns )?(erfolgreich )?eingegangen/,
  /(vielen )?dank für (ihre|deine|ihr) (bewerbung|interesse)/,
  /haben (ihre|deine) bewerbung (erhalten|empfangen)/,
  /danke (dir |ihnen )?für (ihre|deine|dein|ihr) (bewerbung|interesse)/,
  /eingangsbestätigung/,
  /bewerbungseingang/,
  /(ihre|deine) (bewerbung|unterlagen) (ist|sind) (bei uns )?(gut |erfolgreich )?(eingegangen|angekommen)/,
  /wir haben (ihre|deine) (bewerbung|unterlagen|bewerbungsunterlagen) (gut |erfolgreich )?(erhalten|bekommen)/,
  /bewerbung (abgeschlossen|übermittelt|versendet)/,
];

/** Subjects of the mails a portal account sends about itself. */
const ACCOUNT_MAIL = [
  /(verify|confirm|activate) (your |the )?(new )?(e-?mail( address)?|account|candidate account)/,
  /verification (code|link)/,
  /(reset|set) (your )?password|password reset/,
  /(bestätigen|verifizieren|aktivieren) sie (ihre|ihr|dein|deine) (e-?mail|konto)/,
  /(e-?mail(-adresse)?|konto) (bestätigen|verifizieren|aktivieren)/,
  /bestätigungs(code|link)/,
  /passwort (zurücksetzen|vergessen|festlegen)/,
];

/** Whether a mail is about a portal account and so answers no application; decided by the subject alone. */
export const isAccountMail = (subject: string): boolean => ACCOUNT_MAIL.some((p) => p.test(subject.toLowerCase()));

export function classifyReply(subject: string, text: string): Classified {
  const sentences = `${subject}\n${text}`
    .toLowerCase()
    .split(/(?<=[.!?])\s+|\r?\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const hit = (patterns: RegExp[], skipConditional: boolean): boolean =>
    sentences.some((s) => (!skipConditional || !CONDITIONAL.test(s)) && patterns.some((p) => p.test(s)));
  const rejection = hit(REJECTION, false);
  const interview = hit(INTERVIEW, true);
  if (rejection && interview) return { class: "other", conflict: true };
  if (rejection) return { class: "rejection", conflict: false };
  if (interview) return { class: "interview-invite", conflict: false };
  if (hit(CONFIRMATION, false)) return { class: "confirmation", conflict: false };
  return { class: "other", conflict: false };
}
