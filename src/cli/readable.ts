// How the terminal talks to a person: a command's answer laid out as text, and the nearest name
// for a mistyped one. Owns the layout only; pipes and scripts are given JSON instead.

const label = (key: string): string => key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replaceAll("_", " ").toLowerCase();

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const isEmpty = (v: unknown): boolean => v === null || v === undefined || v === "" || (typeof v === "object" && Object.keys(v).length === 0);

const scalar = (v: unknown): string => (isEmpty(v) ? "none" : typeof v === "boolean" ? (v ? "yes" : "no") : String(v));

function lines(value: unknown, listed = false): string[] {
  const indent = (nested: string[]) => nested.map((l) => `  ${l}`);
  if (Array.isArray(value)) {
    return value.flatMap((item) => (isRecord(item) || Array.isArray(item) ? lines(item, true).map((l, i) => `${i === 0 ? "- " : "  "}${l}`) : [`- ${scalar(item)}`]));
  }
  if (!isRecord(value)) return scalar(value).split("\n");
  // In a list the empty fields would bury what sets one entry apart from the next.
  const fields = Object.entries(value).filter(([, v]) => !listed || !isEmpty(v));
  return fields.flatMap(([key, v]) => {
    if (isEmpty(v)) return [`${label(key)}: none`];
    if (Array.isArray(v) && v.every((item) => !isRecord(item) && !Array.isArray(item))) return [`${label(key)}: ${v.map(scalar).join(", ")}`];
    if (isRecord(v) || Array.isArray(v)) return [label(key), ...indent(lines(v, listed))];
    const text = scalar(v).split("\n");
    return text.length === 1 ? [`${label(key)}: ${text[0]}`] : [label(key), ...indent(text)];
  });
}

/** An answer as indented text: one field per line; an empty field reads "none", and is left out of list entries. */
export function readable(value: unknown): string {
  return lines(value).join("\n");
}

/** Edits between two words, a swap of neighbours counting as one. */
function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  const at = (i: number, j: number): number => (d[i] as number[])[j] as number;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      let best = Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) best = Math.min(best, at(i - 2, j - 2) + 1);
      (d[i] as number[])[j] = best;
    }
  }
  return at(a.length, b.length);
}

/** The name a mistyped word most likely meant, or null when none is close. */
export function nearest(word: string, names: readonly string[]): string | null {
  const typed = word.replaceAll("-", "_");
  const [best] = names.map((name) => ({ name, d: distance(typed, name.replaceAll("-", "_")) })).sort((a, b) => a.d - b.d);
  return best && best.d <= Math.min(2, Math.floor(typed.length / 3)) ? best.name : null;
}
