// Preflight check: the profile holds the logistics and skills that scoring and forms read.
// Owns nothing but the check.

import { loadLogistics } from "../../discovery/logistics.ts";
import { loadSkills } from "../../discovery/scoring.ts";
import type { Check } from "./check.ts";

export const profile: Check = {
  name: "profile",
  required: true,
  fix: "Complete profile/personal_profile.yml in the user data directory; `otium init cv` interviews you for it.",
  run({ paths }) {
    loadLogistics(paths.profilePath);
    loadSkills(paths.profilePath);
  },
};
