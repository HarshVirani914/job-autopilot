// The dashboard's model and mailbox settings: save them into autopilot.env and pipeline.yml, list a
// model endpoint's models, and test the model and the mailbox with one live call each. The
// model key goes to the Keychain and is never read back to the browser. The mailbox password is
// not handled here: `otium init mail` stores it.

import { existsSync, readFileSync } from "node:fs";
import { parseDocument } from "yaml";

import { EnvFile } from "../cli/envfile.ts";
import { listModels, mailboxSignIn, pingModel, contextWarning, isLocalEndpoint, localContext } from "../cli/probes.ts";
import { macSystem, SERVICES, type System } from "../cli/system.ts";
import { modelEnv } from "../config/model-env.ts";
import { writeFileAtomic } from "../files/atomic.ts";
import { loadPipelineConfig } from "../pacing/config.ts";
import { errorMessage } from "../util/error.ts";
import { defined, type ControlConfig } from "./control-config.ts";
import { ReviewError } from "./morning.ts";

const system = (cfg: ControlConfig): System => cfg.system ?? macSystem();
const settingsEnv = (cfg: ControlConfig): Record<string, string> => ({ ...new EnvFile(cfg.envFile).values(), ...defined(cfg.env) });

function text(value: unknown, name: string): string {
  if (typeof value !== "string") throw new ReviewError(400, `${name} is text.`);
  return value.trim();
}

function url(value: unknown, name: string, https = false): string {
  const v = text(value, name).replace(/\/+$/, "");
  if (!(https ? /^https:\/\//.test(v) : /^https?:\/\//.test(v))) throw new ReviewError(400, `${name} is a ${https ? "https://" : "http:// or https://"} address.`);
  return v;
}

function names(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new ReviewError(400, `${name} is a list of model names.`);
  return [...new Set((value as string[]).map((v) => v.trim()).filter(Boolean))];
}

/** Which secrets are stored, never their values. */
export async function secretsView(cfg: ControlConfig): Promise<{ modelKey: boolean; imapPassword: boolean; mailflareKey: boolean }> {
  const k = system(cfg).keychain;
  return { modelKey: await k.has(SERVICES.model), imapPassword: await k.has(SERVICES.imap), mailflareKey: await k.has(SERVICES.mailflare) };
}

/** Whether two addresses are the same server (scheme, host and port). */
function sameOrigin(a: string | undefined, b: string): boolean {
  try {
    return a !== undefined && new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * The key to call an endpoint with: the one typed, else the stored one, but only for the endpoint
 * it was saved for, so a request naming another server cannot make this send the stored key
 * there. A server on this Mac needs none.
 */
async function modelKey(cfg: ControlConfig, api: string, typed: unknown): Promise<string> {
  if (typeof typed === "string" && typed.trim()) return typed.trim();
  const stored = sameOrigin(modelEnv(settingsEnv(cfg), "API"), api) ? await system(cfg).keychain.get(SERVICES.model) : null;
  if (stored) return stored;
  if (isLocalEndpoint(api)) return "local";
  throw new ReviewError(400, "This endpoint needs a key: type it in the key field first.");
}

/** Lists the models an endpoint offers (the typed key, or the stored one). */
export async function listEndpointModels(cfg: ControlConfig, body: Record<string, unknown>): Promise<{ ok: boolean; models: string[]; error: string | null }> {
  const api = url(body["api"], "the endpoint");
  const r = await listModels(system(cfg).fetch, api, await modelKey(cfg, api, body["key"]));
  return r.ok ? { ok: true, models: r.models, error: null } : { ok: false, models: [], error: r.error };
}

/** One small call to a model: proves the endpoint, the key and the name work; for a local server, also its context size. */
export async function testModel(cfg: ControlConfig, body: Record<string, unknown>): Promise<{ ok: boolean; ms: number | null; error: string | null; warning: string | null }> {
  const api = url(body["api"], "the endpoint");
  const model = text(body["model"], "the model");
  if (!model) throw new ReviewError(400, "Pick a model to test.");
  const sys = system(cfg);
  const r = await pingModel(sys.fetch, api, await modelKey(cfg, api, body["key"]), model);
  const warning = r.ok && isLocalEndpoint(api) ? contextWarning(await localContext(sys.fetch, api, model), model) : null;
  return r.ok ? { ok: true, ms: r.ms, error: null, warning } : { ok: false, ms: null, error: r.error, warning: null };
}

/** Saves the endpoint, the model names and, when typed, the key. Takes effect when the services start. */
export async function saveModel(cfg: ControlConfig, body: Record<string, unknown>): Promise<void> {
  const file = new EnvFile(cfg.envFile);
  if (body["api"] !== undefined) file.set("AUTOPILOT_MODEL_API", url(body["api"], "the endpoint"));
  if (body["models"] !== undefined) {
    const models = names(body["models"], "models");
    if (models.length === 0) throw new ReviewError(400, "Choose at least one model.");
    file.set("AUTOPILOT_MODEL_MODELS", models.join(","));
  }
  if (body["visionModels"] !== undefined) {
    const vision = names(body["visionModels"], "screenshot models");
    vision.length ? file.set("AUTOPILOT_MODEL_VISION_MODELS", vision.join(",")) : file.unset("AUTOPILOT_MODEL_VISION_MODELS");
  }
  // The older names would shadow the new ones if both stayed.
  for (const old of ["AUTOPILOT_LISA_API", "AUTOPILOT_LISA_MODELS", "AUTOPILOT_LISA_VISION_MODELS"]) file.unset(old);
  const key = body["key"];
  if (typeof key === "string" && key.trim()) await system(cfg).keychain.set(SERVICES.model, "Otium model key", key.trim());
  file.save();
}

/** Saves the mailbox: provider and its server, the account address and the reserve address. */
export function saveMail(cfg: ControlConfig, body: Record<string, unknown>): void {
  const provider = body["provider"];
  if (provider !== undefined && provider !== "imap" && provider !== "mailflare" && provider !== "none") throw new ReviewError(400, "provider is imap, mailflare or none.");
  const file = new EnvFile(cfg.envFile);
  if (provider !== undefined) file.set("AUTOPILOT_MAIL", provider);
  if (body["imapHost"] !== undefined) file.set("AUTOPILOT_IMAP_HOST", text(body["imapHost"], "the IMAP server"));
  if (body["imapUser"] !== undefined) file.set("AUTOPILOT_IMAP_USER", text(body["imapUser"], "the login address"));
  if (body["imapPort"] !== undefined) {
    const port = text(String(body["imapPort"]), "the port");
    if (!/^\d+$/.test(port)) throw new ReviewError(400, "the port is a number.");
    port === "993" ? file.unset("AUTOPILOT_IMAP_PORT") : file.set("AUTOPILOT_IMAP_PORT", port);
  }
  if (body["mailflareUrl"] !== undefined) file.set("MAILFLARE_MCP_URL", url(body["mailflareUrl"], "the Mailflare address", true));
  if (body["address"] !== undefined || body["reserve"] !== undefined) {
    if (!existsSync(cfg.pipelinePath)) throw new ReviewError(404, `No file at ${cfg.pipelinePath}.`);
    const doc = parseDocument(readFileSync(cfg.pipelinePath, "utf8"));
    if (body["address"] !== undefined) doc.setIn(["accounts", "address"], provider === "none" ? "" : text(body["address"], "the account address"));
    if (body["reserve"] !== undefined) doc.setIn(["accounts", "reserve"], text(body["reserve"], "the reserve address") || null);
    writeFileAtomic(cfg.pipelinePath, doc.toString({ lineWidth: 0 }), {
      check: (temp) => {
        try {
          loadPipelineConfig(temp);
        } catch (error) {
          throw new ReviewError(400, errorMessage(error).replaceAll(temp, cfg.pipelinePath));
        }
      },
    });
  }
  file.save();
}

/** Signs in to the saved mailbox with its stored secret; no mail is opened. */
export async function testMail(cfg: ControlConfig): Promise<{ ok: boolean; error: string | null }> {
  const sys = system(cfg);
  const env: Record<string, string | undefined> = settingsEnv(cfg);
  const provider = env["AUTOPILOT_MAIL"] ?? "none";
  if (provider === "none") return { ok: false, error: "No mailbox is chosen." };
  if (provider === "imap") env["AUTOPILOT_IMAP_PASSWORD"] = (await sys.keychain.get(SERVICES.imap)) ?? undefined;
  if (provider === "mailflare") env["MAILFLARE_MCP_KEY"] = (await sys.keychain.get(SERVICES.mailflare)) ?? undefined;
  const address = loadPipelineConfig(cfg.pipelinePath).accounts.address;
  if (!address) return { ok: false, error: "Set the account address first." };
  try {
    const source = sys.mailSource(env);
    if (!source) return { ok: false, error: "The mailbox settings are incomplete. For IMAP, run otium init mail to store the password." };
    const r = await mailboxSignIn(source, address);
    return r.ok ? { ok: true, error: null } : { ok: false, error: r.error };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}
