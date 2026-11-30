// The dashboard's keys and passwords: whether each is stored, and the write-only actions on them
// (store, forget, rotate). A value goes to the Keychain and is never sent back; the rules of what
// each secret allows are src/secrets/secrets.ts.

import { macSystem } from "../cli/system.ts";
import { SecretError, Secrets } from "../secrets/secrets.ts";
import type { ControlConfig } from "./control-config.ts";
import { ReviewError } from "./morning.ts";

const secretsOf = (cfg: ControlConfig): Secrets => new Secrets(cfg.system ?? macSystem());

/** Each secret with "stored" or "missing", and what the dashboard may do with it. */
export async function secretsStatus(cfg: ControlConfig): Promise<{ secrets: Awaited<ReturnType<Secrets["status"]>> }> {
  return { secrets: await secretsOf(cfg).status() };
}

/** Stores, forgets or rotates one secret; answers what to do next. A refusal is a 400 naming why. */
export async function changeSecret(cfg: ControlConfig, action: "set" | "delete" | "rotate", body: Record<string, unknown>): Promise<{ message: string }> {
  const id = body["id"];
  if (typeof id !== "string") throw new ReviewError(400, "id names the secret.");
  const secrets = secretsOf(cfg);
  try {
    if (action === "set") {
      if (typeof body["value"] !== "string") throw new ReviewError(400, "value is the secret, as text.");
      return { message: (await secrets.set(id, body["value"])) || "Stored." };
    }
    if (action === "delete") return { message: (await secrets.delete(id)) || "Forgotten." };
    return { message: await secrets.rotate(id) };
  } catch (error) {
    if (error instanceof SecretError) throw new ReviewError(400, error.message);
    throw error;
  }
}
