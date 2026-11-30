// `otium secrets`: the keys and passwords in the Keychain from the terminal. status says stored or missing,
// set reads a value without echo (or from a pipe), delete and rotate follow the rules of src/secrets/.
// Never prints a secret. ensure is the launcher's: it makes sure the pipeline token exists.

import { join } from "node:path";

import type { Context } from "./context.ts";
import { SECRETS, Secrets } from "../secrets/secrets.ts";
import { errorMessage } from "../util/error.ts";

const USAGE = `otium secrets status | set ID | delete ID | rotate ID
  status      each secret: stored or missing (never the value)
  set ID      store a secret you type: ${SECRETS.filter((s) => s.typed).map((s) => s.id).join(", ")} (typed without echo, or piped in)
  delete ID   forget a secret
  rotate ID   make a new pipeline token (pipeline-token); the Hermes gateway then needs one restart
`;

/** Runs `otium secrets ...`; returns the exit code. `readValue` asks for a secret without echo. */
export async function runSecrets(args: string[], ctx: Context, readValue: (message: string) => Promise<string>, out: (line: string) => void, err: (line: string) => void): Promise<number> {
  const secrets = new Secrets(ctx.system);
  const [action, id] = args;
  try {
    switch (action) {
      case "status":
        for (const s of await secrets.status()) out(`${s.status === "stored" ? "stored " : "missing"}  ${s.id}  ${s.label}`);
        return 0;
      case "set": {
        if (!id) break;
        const label = SECRETS.find((s) => s.id === id)?.label ?? id;
        const after = await secrets.set(id, await readValue(`${label} (hidden)`));
        out(`Stored ${id} in the Keychain.${after ? ` ${after}` : ""}`);
        return 0;
      }
      case "delete": {
        if (!id) break;
        const after = await secrets.delete(id);
        out(`${id} is not in the Keychain now.${after ? ` ${after}` : ""}`);
        return 0;
      }
      case "rotate": {
        if (!id) break;
        out(`Made a new ${id}. ${await secrets.rotate(id)}`);
        return 0;
      }
      case "ensure": {
        const made = await secrets.ensureToken(join(ctx.root, "runs", "services", "pipeline.token"));
        if (made) out(`The pipeline token is ${made === "migrated" ? "moved from runs/services/pipeline.token into the Keychain" : "made and stored in the Keychain"}.`);
        return 0;
      }
    }
    err(USAGE);
    return 2;
  } catch (error) {
    err(`${errorMessage(error)}\n`);
    return 1;
  }
}
