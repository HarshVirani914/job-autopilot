// Fake CV program for tests of what a CV command reads: prints the profile and one story card
// as they are in the directory it runs in, and writes a file into the application folder.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, app] = process.argv.slice(2);
process.stdout.write(readFileSync("stories/northwind.yml", "utf8"));
process.stdout.write(readFileSync("profile/personal_profile.yml", "utf8"));
writeFileSync(join(app, "fit.md"), "seen\n");
