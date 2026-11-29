// Init step "search": what the user is looking for (kinds of work, titles, places,
// salary) written to their search file. Does not run discovery.

import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homePath } from "../envfile.ts";
import { YamlFile } from "../yamlfile.ts";
import { type Wizard, saveEnv, absolute, shown } from "./shared.ts";
import { region, money } from "./region.ts";

const KINDS: { key: string; label: string; dach?: boolean; per: string; amount: string }[] = [
  { key: "full_time", label: "Full-time", per: "a year", amount: "60000" },
  { key: "internship", label: "Internship", per: "a month", amount: "1800" },
  { key: "werkstudent", label: "Working student (Werkstudent)", dach: true, per: "an hour", amount: "18" },
];

/** Writes the search file from the user's answers and saves its path. */
export async function stepSearch(w: Wizard): Promise<void> {
  const { ctx, p } = w;
  const current = absolute(w, ctx.env["AUTOPILOT_SEARCH"] ?? join(ctx.root, "search.yml"));
  const search = new YamlFile(current);
  const titles = (lang: string) => ((search.doc.getIn(["titles", lang]) as { toJSON(): unknown } | undefined)?.toJSON() as string[] | undefined) ?? [];
  const profile = existsSync(ctx.paths.profilePath) ? new YamlFile(ctx.paths.profilePath) : null;
  const r = region(profile?.str(["application_details", "address", "country"]) ?? "");
  const salary = (key: string) => profile?.str(["application_details", "salary_expectation", key]) ?? "";
  const target = join(ctx.paths.dataDir, "search.yml");
  const ownSearch = current === target;
  if (ownSearch) {
    const en = titles("en");
    const set = KINDS.filter((k) => salary(k.key)).map((k) => `${k.label.toLowerCase()} ${salary(k.key)}`);
    const keep = await p.select({
      message: `You look for ${en.slice(0, 6).join(", ")}${en.length > 6 ? ", ..." : ""}${set.length ? `; salary: ${set.join(", ")}` : ""}.`,
      options: [
        { value: "keep", label: "Keep it" },
        { value: "change", label: "Change it" },
      ],
    });
    if (keep === "keep") return;
  }

  const kinds = KINDS.filter((k) => !k.dach || r.dach || salary(k.key));
  const chosen = await p.multiselect({
    message: "Which kinds of jobs?",
    options: kinds.map((k) => ({ value: k.key, label: k.label })),
    initial: kinds.filter((k) => salary(k.key)).map((k) => k.key),
    required: true,
  });
  const list = (v: string) => v.split(",").map((s) => s.trim()).filter(Boolean);
  const en = list(await p.text({
    message: "Job titles or topics, comma-separated",
    initial: ownSearch ? titles("en").join(", ") : undefined,
    placeholder: "Data Engineer, Backend, Python, Platform",
  }));
  const de = r.dach || (ownSearch && titles("de").length)
    ? list(await p.text({ message: "The same in German, for German postings (optional)", initial: ownSearch ? titles("de").join(", ") || undefined : undefined, optional: true, placeholder: "Dateningenieur, Softwareentwicklung" }))
    : [];

  if (profile) {
    p.section("Salary");
    p.log("info", "Forms often ask for it. Leave one empty and the agent leaves that field for you.");
    for (const k of KINDS) {
      const value = chosen.includes(k.key)
        ? await p.text({ message: `${k.label}, ${k.per}`, initial: salary(k.key) || undefined, placeholder: money(r, k.amount), optional: true })
        : "";
      profile.set(["application_details", "salary_expectation", k.key], value);
    }
    profile.save();
  }

  if (!ownSearch) cpSync(current, target);
  const out = new YamlFile(target);
  out.set(["titles", "en"], en);
  out.set(["titles", "de"], de);
  out.save();
  saveEnv(w, { AUTOPILOT_SEARCH: homePath(target, ctx.system.home) });
  p.log("success", `Saved to ${shown(w, target)}. Places, exclusions and scoring are in the same file.`);
}

// --- 6. Mailbox --------------------------------------------------------------------------
