// Init step "you": the user's identity, contact and application-form details written to
// their profile. Replaces the example person's values; does not touch stories or the library.

import { existsSync } from "node:fs";
import { EXAMPLE_NAME, YamlFile } from "../yamlfile.ts";
import { type Wizard, shown, email } from "./shared.ts";
import { region, DISCOVERY_COUNTRIES } from "./region.ts";

/** Fills the profile from the user's answers; requires the profile made by the data step. */
export async function stepYou(w: Wizard): Promise<void> {
  const { ctx, p } = w;
  if (!existsSync(ctx.paths.profilePath)) {
    p.log("error", `No profile at ${shown(w, ctx.paths.profilePath)}: run \`otium init data\` first.`);
    return;
  }
  const profile = new YamlFile(ctx.paths.profilePath);
  const isExample = profile.str(["personal", "full_name"]) === EXAMPLE_NAME;
  if (!isExample) {
    const keep = await p.select({
      message: `Your details are set (${profile.str(["personal", "full_name"])}, ${profile.str(["personal", "location", "display"])}, ${profile.str(["personal", "email"])}).`,
      options: [
        { value: "keep", label: "Keep them" },
        { value: "edit", label: "Go through them again" },
      ],
    });
    if (keep === "keep") return;
  }
  const was = (path: string[]) => (isExample ? "" : profile.str(path));
  const ask = async (path: string[], message: string, o: { optional?: boolean; placeholder?: string; validate?: (v: string) => string | undefined } = {}) => {
    const value = await p.text({ message, initial: was(path) || undefined, placeholder: o.placeholder, optional: o.optional, validate: o.validate });
    profile.set(path, value);
    return value;
  };
  if (isExample) {
    // Nothing of the example person may stay behind in a field the user skips.
    profile.set(["application_details", "address", "street"], "");
    profile.set(["application_details", "address", "postal_code"], "");
    profile.set(["application_details", "nationality"], "");
    profile.set(["application_details", "date_of_birth"], "");
    profile.set(["application_details", "salutation"], { en: "", de: "" });
    for (const k of ["werkstudent", "internship", "full_time"]) profile.set(["application_details", "salary_expectation", k], "");
    profile.set(["personal", "links", "linkedin"], { handle: "", url: "" });
    profile.set(["personal", "links", "github"], { handle: "", url: "" });
    profile.set(["personal", "links", "portfolio"], "");
  }

  p.section("You");
  const name = await ask(["personal", "full_name"], "Full name");
  profile.set(["personal", "preferred_name"], was(["personal", "preferred_name"]) || name.split(/\s+/)[0]);
  const country = await ask(["application_details", "address", "country"], "Country you live in", { placeholder: "Germany, India, United Kingdom, ..." });
  const city = await ask(["personal", "location", "city"], "City");
  profile.set(["personal", "location", "display"], `${city}, ${country}`);
  profile.set(["personal", "location", "display_de"], city);
  profile.set(["application_details", "address", "city"], city);
  profile.set(["logistics", "current_location"], city);
  if (!DISCOVERY_COUNTRIES.includes(country.trim().toLowerCase())) {
    p.note(
      `Job discovery searches Germany today, plus remote roles open to Europe.\nJobs in ${country} are not found yet; tailoring and applying work the same anywhere.`,
      "Heads up",
    );
  }
  const r = region(country);

  p.section("How employers reach you");
  await ask(["personal", "email"], "Email", { validate: email });
  await ask(["personal", "phone", "display"], "Phone", { placeholder: `${r.dial} ...` });
  const link = async (key: string, message: string, placeholder: string) => {
    const url = await p.text({ message, initial: was(["personal", "links", key, "url"]) || undefined, placeholder, optional: true });
    profile.set(["personal", "links", key], { handle: url ? (url.replace(/\/+$/, "").split("/").pop() ?? "") : "", url });
  };
  await link("linkedin", "LinkedIn (optional)", "https://www.linkedin.com/in/you");
  await link("github", "GitHub or portfolio (optional)", "https://github.com/you");

  p.section("Application forms");
  const forms = await p.select({
    message: "Some forms also ask for your postal address, nationality and date of birth.",
    options: [
      { value: "now", label: "Fill them in now", hint: "used only on forms, never on your CV" },
      { value: "skip", label: "Skip", hint: "the agent leaves those fields for you" },
    ],
  });
  if (forms === "now") {
    await ask(["application_details", "address", "street"], "Street and number", { optional: true });
    await ask(["application_details", "address", "postal_code"], "Postal code", { optional: true });
    await ask(["application_details", "nationality"], "Nationality", { optional: true });
    await ask(["application_details", "date_of_birth"], "Date of birth (YYYY-MM-DD)", {
      optional: true,
      validate: (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? undefined : "Use YYYY-MM-DD."),
    });
  }
  profile.save();
  p.log("success", `Saved to ${shown(w, ctx.paths.profilePath)}.`);
}
