// Preflight check: documents.yml, which staging needs for every job, exists and is valid.
// Owns nothing but the check; the documents module reads the file.

import { loadDocuments } from "../../documents/config.ts";
import type { Check } from "./check.ts";

export const documentsConfig: Check = {
  name: "documents config",
  required: true,
  fix: "Write documents.yml in the user data directory; examples/user-data/documents.yml shows its shape.",
  run: ({ paths }) => void loadDocuments(paths.documentsConfigPath),
};
