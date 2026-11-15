// Place names for the location filter: which country a place in a posting's location
// is in, when search.yml's own places do not name it. The list is built from GeoNames
// (data/geonames/places.tsv, scripts/build-places.ts, CC BY 4.0): German places of 500
// or more inhabitants and foreign cities of 15,000 or more. A name that is both German
// and foreign is German. Country names come from Intl in English and German, and a
// location part may start with a two- or three-letter country code ("IT - Roma",
// "IRL-Munster"; the three-letter codes are data/geonames/countries.tsv).

import { readFileSync } from "node:fs";

const PLACES_FILE = new URL("../../data/geonames/places.tsv", import.meta.url);
const COUNTRIES_FILE = new URL("../../data/geonames/countries.tsv", import.meta.url);
/** Place names are matched up to this many words long ("Frankfurt am Main"). */
const MAX_WORDS = 4;
const WORD = /[\p{L}\p{M}][\p{L}\p{M}'’]*/gu;

interface Index {
  /** Place name to country code. */
  places: Map<string, string>;
  /** Country name (English or German) to country code. */
  countries: Map<string, string>;
  /** Three-letter country code to two-letter. */
  alpha3: Map<string, string>;
}

let index: Index | null = null;

/** Lower case, with hyphens as spaces and without dots: "Saint-Médard" and "St. Pölten" match word runs. */
const key = (name: string): string =>
  name.normalize("NFC").toLowerCase().replace(/[-‐]+/gu, " ").replace(/\./gu, "").replace(/\s+/gu, " ").trim();

function placeIndex(): Index {
  if (index) return index;
  const places = new Map<string, string>();
  for (const line of readFileSync(PLACES_FILE, "utf8").split("\n")) {
    const [name, country] = line.split("\t");
    // Two spellings may meet in one key; German wins, as in the list itself.
    if (name && country && places.get(key(name)) !== "DE") places.set(key(name), country);
  }
  const countries = new Map<string, string>();
  for (const code of regionCodes()) {
    for (const locale of ["en", "de"]) {
      const name = new Intl.DisplayNames([locale], { type: "region", fallback: "none" }).of(code);
      if (name) countries.set(key(name), code);
    }
  }
  const alpha3 = new Map<string, string>();
  for (const line of readFileSync(COUNTRIES_FILE, "utf8").split("\n")) {
    const [three, two] = line.split("\t");
    if (three && two) alpha3.set(three, two);
  }
  index = { places, countries, alpha3 };
  return index;
}

function regionCodes(): string[] {
  const codes: string[] = [];
  const names = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
  for (let a = 65; a <= 90; a++) {
    for (let b = 65; b <= 90; b++) {
      const code = String.fromCharCode(a, b);
      if (names.of(code) !== undefined) codes.push(code);
    }
  }
  return codes;
}

const COUNTRY_CODES = new Set(regionCodes());

export interface PlacesNamed {
  /** A German place is named. */
  german: boolean;
  /** Countries of the foreign places named. */
  foreign: Set<string>;
  /** Countries named outright: by name ("Norway", "Frankreich") or as a code before a place ("IT - Roma", "IRL-Munster"). */
  countries: Set<string>;
}

/**
 * The places and countries a location part names. Places are runs of one to four
 * words (a hyphen separates words), so "Mülheim an der Ruhr", "São Paulo" and the Pune
 * of "IND-Pune-Smartworks" are found inside longer text.
 */
export function placesIn(text: string): PlacesNamed {
  const { places, countries, alpha3 } = placeIndex();
  const named: PlacesNamed = { german: false, foreign: new Set(), countries: new Set() };
  const words = [...text.matchAll(WORD)].map((m) => key(m[0]));
  for (let i = 0; i < words.length; i++) {
    for (let n = 1; n <= MAX_WORDS && i + n <= words.length; n++) {
      const run = words.slice(i, i + n).join(" ");
      const country = countries.get(run);
      if (country) named.countries.add(country);
      const place = places.get(run);
      if (place === "DE") named.german = true;
      else if (place) named.foreign.add(place);
    }
  }
  const code = /^\s*([A-Z]{2,3})\s*-\s*\S/.exec(text)?.[1] ?? "";
  const country = code.length === 3 ? alpha3.get(code) : COUNTRY_CODES.has(code) ? code : undefined;
  if (country) named.countries.add(country);
  return named;
}
