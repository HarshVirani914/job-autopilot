// What the agent is shown of a page. Playwright MCP answers an action with a link to a
// snapshot file, which an agent without file access cannot open, so the browser proxy
// answers with the page instead: in full when it is a new page, otherwise what changed,
// with the problems the page shows put first. Everything here works on redacted text.

import type { Page } from "./page.ts";

/** What an action's answer spends on the page: a whole new page, or the changes to one. */
const NEW_PAGE_MAX = 18_000;
const CHANGES_MAX = 9_000;
/** A browser_snapshot or browser_find answer; Hermes moves anything over 100,000 characters into a file the agent cannot read. */
const READ_MAX = 86_000;
const LINE_MAX = 400;
const PROBLEMS_MAX = 12;
const REMOVED_MAX = 8;

/** Lines kept first when a page is too long: what is acted on, headings, and what the page reports. */
const KEY_LINE =
  /^\s*- '?(button|link|textbox|searchbox|combobox|checkbox|radio|switch|slider|spinbutton|tab|option|menuitem\w*|dialog|alertdialog|alert|status|heading|iframe)\b/;
const REPORTED = /^\s*- '?(alert|alertdialog)\b|\[invalid/;
const PROBLEM_WORDS =
  /\berror\b|fehler(?!frei)|ungültig|\binvalid\b|erforderlich|pflichtfeld|\brequired\b|bitte (geben|wählen|füllen|bestätigen|laden)|please (enter|select|fill|choose|provide|upload)/i;

/** The page after an action. `before` is the page the agent was last shown, or null. */
export function pageView(before: Page | null, after: Page): string {
  const parts = [shorten(after.header, 4_000)];
  const lines = split(after.tree);
  const changed = before && samePage(before.url, after.url) ? changes(split(before.tree), lines) : null;
  // More than half the page new is a new page, whatever its URL.
  const diff = changed && (changed.added.length < 10 || changed.added.length <= lines.length / 2) ? changed : null;
  const problems = (diff ? diff.added : lines)
    .filter((line) => REPORTED.test(line) || (diff !== null && PROBLEM_WORDS.test(line)))
    .slice(0, PROBLEMS_MAX);
  if (problems.length > 0) parts.push(`### Problems shown on the page\n${problems.map((l) => shorten(l.trim(), LINE_MAX)).join("\n")}`);
  if (diff === null) {
    parts.push(`### Snapshot\n\`\`\`yaml\n${fit(lines, NEW_PAGE_MAX)}\n\`\`\``);
  } else if (diff.added.length === 0 && diff.removed.length === 0) {
    parts.push(
      "### What changed\nNothing changed on the page. If you expected a change, the action missed: act on the control itself (not its container or label), close anything covering it, or wait with browser_wait_for.",
    );
  } else {
    const shown = diff.added.length > 0 ? `\`\`\`yaml\n${fit(diff.added, CHANGES_MAX)}\n\`\`\`` : "Nothing new.";
    const gone = diff.removed.slice(0, REMOVED_MAX).map((l) => `  ${shorten(l.trim(), 160)}`);
    parts.push(
      [
        "### What changed",
        "New or changed elements (the rest is as you last saw it, with the same refs):",
        shown,
        ...(gone.length > 0 ? [`Gone (${diff.removed.length}):`, ...gone] : []),
      ].join("\n"),
    );
  }
  return parts.join("\n");
}

/** A browser_snapshot or browser_find answer, cut to what the agent harness passes on whole. */
export function readView(text: string): string {
  return text.length <= READ_MAX ? text : fit(split(text), READ_MAX);
}

/** Why an action failed, in words that say what to do instead. */
export function failureHint(text: string): string | null {
  if (/intercepts pointer events/.test(text)) {
    return "Something covers that element: close the cookie banner, dialog or menu shown on the page first, then try again.";
  }
  if (/not found in the current page snapshot|does not match any elements/.test(text)) {
    return "That element is gone: use a ref from the page shown here.";
  }
  if (/is not an <input>|not an <input>|Element is not a <select>/.test(text)) {
    return "That is a custom control: click it, then click the option it opens (or type with browser_type on the field inside it; a slider takes ArrowLeft and ArrowRight once clicked).";
  }
  if (/can only be used when there is related modal state present/.test(text)) {
    return "No file chooser is open: click the page's upload control first, then call browser_file_upload.";
  }
  if (/element is not visible|element is not enabled|Timeout \d+ms exceeded/.test(text)) {
    return "The element could not be acted on: it is hidden, disabled or covered. Act on the visible control or its label, or fill what must come before it.";
  }
  return null;
}

function samePage(a: string | null, b: string | null): boolean {
  return a?.split("#")[0] === b?.split("#")[0];
}

function changes(before: string[], after: string[]): { added: string[]; removed: string[] } {
  const key = (line: string): string => line.trim().replace(/ \[(active|cursor=pointer)\]/g, "");
  const left = new Map<string, number>();
  for (const line of before) left.set(key(line), (left.get(key(line)) ?? 0) + 1);
  const added = after.filter((line) => {
    const n = left.get(key(line)) ?? 0;
    if (n === 0) return true;
    left.set(key(line), n - 1);
    return false;
  });
  const removed = [...left].flatMap(([line, n]) => Array<string>(n).fill(line));
  return { added, removed };
}

/** `lines` in their order within `max` characters: the key lines first, then as much of the rest as fits. */
function fit(lines: string[], max: number): string {
  const short = lines.map((line) => shorten(line, LINE_MAX));
  const whole = short.join("\n");
  if (whole.length <= max) return whole;
  const room = max - 250; // for the note below
  const keep = new Set<number>();
  let used = 0;
  const take = (indexes: number[], budget: number): void => {
    for (const i of indexes) {
      if (keep.has(i)) continue;
      const size = (short[i]?.length ?? 0) + 1;
      if (used + size > budget) break;
      keep.add(i);
      used += size;
    }
  };
  const all = short.map((_, i) => i);
  const key = all.filter((i) => KEY_LINE.test(short[i] ?? ""));
  // The top and the bottom (where Next and Submit are) when even the key lines are too many.
  take(key, room * 0.55);
  take([...key].reverse(), room * 0.85);
  take(all, room);
  const kept = short.filter((_, i) => keep.has(i)).join("\n");
  return `${kept}\n# ${lines.length - keep.size} lines left out of this long page: browser_find looks through all of it, browser_snapshot with target shows one part.`;
}

function split(text: string): string[] {
  return text === "" ? [] : text.split(/\r?\n/);
}

function shorten(text: string, max: number): string {
  if (text.length <= max) return text;
  // A long line keeps its ref.
  const ref = /\[ref=[\w-]+\]/.exec(text.slice(max - 30))?.[0];
  return `${text.slice(0, max - 30)}…${ref ? ` ${ref}` : ""}`;
}
