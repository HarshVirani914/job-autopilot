// Builds data/geonames/places.tsv, the place list the location filter reads, from
// GeoNames cities500.txt (https://download.geonames.org/export/dump/cities500.zip,
// CC BY 4.0). Run: node scripts/build-places.ts path/to/cities500.txt
//
// Kept: every German place of 500 or more inhabitants (name and ASCII name), and every
// foreign city of 15,000 or more (name and ASCII name; for cities of 100,000 or more
// also their Latin-script alternate names, so "Warszawa" and "Roma" are known). A name
// that is also a German place is German only. Each line is "name<TAB>country code".

import { readFileSync, writeFileSync } from "node:fs";

const [input, countryInfo] = process.argv.slice(2);
if (!input || !countryInfo) throw new Error("usage: node scripts/build-places.ts cities500.txt countryInfo.txt");

const LATIN = /^[\p{Script=Latin}][\p{Script=Latin}\p{M}' .-]*$/u;
const german = new Set<string>();
const foreign = new Map<string, string>();
const key = (name: string): string => name.normalize("NFC").toLowerCase();

const rows = readFileSync(input, "utf8").split("\n").filter((l) => l !== "").map((l) => l.split("\t"));
for (const r of rows) {
  const [, name = "", ascii = "", alternates = ""] = r;
  const country = r[8] ?? "";
  const population = Number(r[14] ?? 0);
  const names = [name, ascii];
  if (country === "DE") {
    for (const n of names) german.add(n.trim());
  } else if (population >= 15_000) {
    if (population >= 100_000) names.push(...alternates.split(",").filter((a) => LATIN.test(a)));
    for (const n of names.map((x) => x.trim())) {
      if (n.length >= 4 && !foreign.has(key(n))) foreign.set(key(n), `${n}\t${country}`);
    }
  }
}
const germanKeys = new Set([...german].map(key));
const lines = [
  ...[...german].filter((n) => n.length >= 3).map((n) => `${n}\tDE`),
  ...[...foreign].filter(([k]) => !germanKeys.has(k)).map(([, line]) => line),
].sort((a, b) => a.localeCompare(b));
const unique = [...new Map(lines.map((l) => [key(l), l])).values()];
writeFileSync(new URL("../data/geonames/places.tsv", import.meta.url), `${unique.join("\n")}\n`);
console.log(`${unique.length} names (${germanKeys.size} German)`);

const codes = readFileSync(countryInfo, "utf8")
  .split("\n")
  .filter((l) => l !== "" && !l.startsWith("#"))
  .map((l) => l.split("\t"))
  .filter(([iso2, iso3]) => /^[A-Z]{2}$/.test(iso2 ?? "") && /^[A-Z]{3}$/.test(iso3 ?? ""))
  .map(([iso2, iso3]) => `${iso3}\t${iso2}`)
  .sort();
writeFileSync(new URL("../data/geonames/countries.tsv", import.meta.url), `${codes.join("\n")}\n`);
console.log(`${codes.length} country codes`);
