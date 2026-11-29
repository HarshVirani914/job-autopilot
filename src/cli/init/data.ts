// Init step "data": chooses or creates the user data directory (a copy of the example)
// and saves its path. Does not fill in any personal fact; later steps do.

import { cpSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { homePath } from "../envfile.ts";
import { Tracker } from "../../tracker/tracker.ts";
import { type Wizard, saveEnv, absolute, shown } from "./shared.ts";

const EXAMPLE_DIR = "examples/user-data";
const EXAMPLE_APPLICATION = "applications/ExampleCorp_WerkstudentAI";

/** Picks or creates the user data directory and saves AUTOPILOT_DATA; warns about folders launchd cannot read. */
export async function stepData(w: Wizard): Promise<void> {
  const { ctx, p } = w;
  const current = ctx.paths.dataDir;
  if (existsSync(join(current, "profile", "personal_profile.yml"))) {
    const keep = await p.select({
      message: `Your data is in ${shown(w, current)}.`,
      options: [
        { value: "keep", label: "Keep it" },
        { value: "other", label: "Use another folder" },
      ],
    });
    if (keep === "keep") return;
  }
  const how = await p.select({
    message: "Where should your profile, CV text and applications live?",
    options: [
      { value: "new", label: "Make a new folder", hint: "starts from the example person, which you then replace" },
      { value: "existing", label: "Use a folder I already have", hint: "the same layout as examples/user-data" },
    ],
  });
  const suggestion = homePath(join(ctx.root, "user"), ctx.system.home);
  const dir = absolute(w, await p.text({
    message: how === "new" ? "Folder for your data" : "Your data folder",
    initial: how === "new" ? suggestion : undefined,
    placeholder: suggestion,
    validate: (v) => {
      const abs = absolute(w, v);
      if (how === "existing" && !existsSync(join(abs, "profile", "personal_profile.yml"))) return "No profile/personal_profile.yml there.";
      if (how === "new" && existsSync(abs) && readdirSync(abs).length > 0) return "That folder is not empty: pick a new one, or use it as an existing folder.";
      return undefined;
    },
  }));
  if (/^\/Users\/[^/]+\/(Desktop|Documents|Downloads)(\/|$)/.test(dir)) {
    p.log("warn", "macOS keeps launchd jobs out of Desktop, Documents and Downloads, so the automatic start cannot read this folder.");
  }
  if (how === "new") {
    cpSync(join(ctx.root, EXAMPLE_DIR), dir, { recursive: true });
    rmSync(join(dir, EXAMPLE_APPLICATION), { recursive: true, force: true });
    rmSync(join(dir, "applications", "tracker.yml"), { force: true });
    Tracker.use(dir, () => undefined);
    p.log("success", `Made ${shown(w, dir)} from the example. The next steps replace the example person with you.`);
  }
  const insideRepo = !relative(ctx.root, dir).startsWith("..");
  if (insideRepo && relative(ctx.root, dir) !== "user") p.log("warn", "This folder is inside the repository: check that git ignores it.");
  saveEnv(w, { AUTOPILOT_DATA: homePath(dir, ctx.system.home) });
}
