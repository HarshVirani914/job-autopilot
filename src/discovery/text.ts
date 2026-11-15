// Helpers the discovery adapters share for reading loosely typed API responses.

/** Unescapes once more when the HTML arrives escaped (Greenhouse), then strips tags. */
export function htmlToText(value: string): string {
  const html = decodeEntities(value);
  return decodeEntities(
    html
      .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<\s*(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  auml: "ä",
  ouml: "ö",
  uuml: "ü",
  Auml: "Ä",
  Ouml: "Ö",
  Uuml: "Ü",
  szlig: "ß",
};

export function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : match;
    }
    return NAMED_ENTITIES[code] ?? match;
  });
}

/** An ISO timestamp from a date string or epoch milliseconds, or null. */
export function isoDate(value: unknown): string | null {
  if (typeof value === "number") return Number.isFinite(value) ? new Date(value).toISOString() : null;
  if (typeof value !== "string" || value === "") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** A trimmed non-empty string, or null. */
export function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** A source id from a number or a non-empty string, or null. */
export function idOf(value: unknown): string | null {
  return typeof value === "number" || (typeof value === "string" && value.trim() !== "") ? String(value).trim() : null;
}

export function preview(value: unknown): string {
  return JSON.stringify(value)?.slice(0, 80) ?? String(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Appends "(Remote)" or "(Hybrid)" when the location does not say so, so the work-mode filter sees it. */
export function withWorkMode(location: string, mode: "remote" | "hybrid" | null): string {
  if (mode === null || new RegExp(`\\b${mode}\\b`, "i").test(location)) return location;
  const label = mode === "remote" ? "Remote" : "Hybrid";
  return location === "" ? label : `${location} (${label})`;
}

/** Whether `value` is a date before `now`: a closing date that has passed. */
export function isPast(value: unknown, now: Date): boolean {
  const iso = isoDate(value);
  return iso !== null && Date.parse(iso) < now.getTime();
}

/** The non-empty parts, without repeats, joined: "Berlin, Germany" from city, region and country. */
export function joined(parts: (string | null)[], separator = ", "): string {
  return [...new Set(parts.filter((p): p is string => p !== null && p !== ""))].join(separator);
}
