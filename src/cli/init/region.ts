// Country facts the init steps need (currency, dial code, DACH flag), and the countries
// discovery searches today. Pure data and formatting.

export interface Region {
  currency: string;
  dial: string;
  /** Germany, Austria or Switzerland: working-student jobs and German titles apply. */
  dach: boolean;
}

const REGIONS: Record<string, Region> = {
  germany: { currency: "€", dial: "+49", dach: true },
  austria: { currency: "€", dial: "+43", dach: true },
  switzerland: { currency: "CHF", dial: "+41", dach: true },
  france: { currency: "€", dial: "+33", dach: false },
  netherlands: { currency: "€", dial: "+31", dach: false },
  belgium: { currency: "€", dial: "+32", dach: false },
  spain: { currency: "€", dial: "+34", dach: false },
  italy: { currency: "€", dial: "+39", dach: false },
  portugal: { currency: "€", dial: "+351", dach: false },
  ireland: { currency: "€", dial: "+353", dach: false },
  "united kingdom": { currency: "£", dial: "+44", dach: false },
  uk: { currency: "£", dial: "+44", dach: false },
  "united states": { currency: "$", dial: "+1", dach: false },
  usa: { currency: "$", dial: "+1", dach: false },
  canada: { currency: "CA$", dial: "+1", dach: false },
  india: { currency: "₹", dial: "+91", dach: false },
  australia: { currency: "A$", dial: "+61", dach: false },
};

/** Where job discovery searches today (src/discovery/filters.ts). */
export const DISCOVERY_COUNTRIES = ["germany"];

export function region(country: string): Region {
  return REGIONS[country.trim().toLowerCase()] ?? { currency: "", dial: "+", dach: false };
}

export function money(r: Region, amount: string): string {
  if (!r.currency) return amount;
  return r.currency === "€" || r.currency === "CHF" ? `${amount} ${r.currency}` : `${r.currency}${amount}`;
}
