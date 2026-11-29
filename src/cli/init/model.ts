// Init step "model": the model endpoint and model names for Hermes, checked with a live
// call. Skipped for agents that use the user's own account. The key goes to the Keychain.

import { contextWarning, isLocalEndpoint, listModels, localContext, pingModel } from "../probes.ts";
import type { Choice } from "../prompter.ts";
import { modelEnv, modelNames } from "../../config/model-env.ts";
import { SERVICES } from "../system.ts";
import { type Wizard, saveEnv, localKey, storedSecret } from "./shared.ts";

/** Saves the endpoint and model names after listing models and a test call; skips when the agent is not Hermes. */
export async function stepModel(w: Wizard): Promise<void> {
  const { ctx, p } = w;
  const agent = ctx.env["AUTOPILOT_AGENT"];
  if (agent && agent !== "hermes") {
    p.log("info", `Not needed: ${agent === "claude" ? "Claude Code" : agent === "codex" ? "Codex" : agent} uses the model of your own account. Run \`otium init model\` if you also use Hermes.`);
    return;
  }
  p.note(
    [
      "The agent's model calls go to an OpenAI-compatible endpoint: your own server, OpenRouter,",
      "a provider's API or a local one (LM Studio, Ollama, vLLM). Its key stays in the Keychain;",
      "the agent never sees it.",
    ].join("\n"),
    "Model",
  );
  for (;;) {
    const api = (await p.text({
      message: "Endpoint base URL (the part before /chat/completions)",
      initial: modelEnv(ctx.env, "API"),
      placeholder: "https://openrouter.ai/api/v1, or a local one: http://localhost:11434/v1 (Ollama), http://localhost:8080/v1 (llama.cpp)",
      validate: (v) => (/^https?:\/\//.test(v) ? undefined : "An http:// or https:// URL."),
    })).replace(/\/+$/, "");
    // A server on this machine needs no real key; a placeholder keeps the proxy's header filled.
    const local = isLocalEndpoint(api);
    const key = local ? (await ctx.system.keychain.get(SERVICES.model)) ?? (await localKey(w)) : await storedSecret(w, SERVICES.model, "model API key");
    const listed = await p.spin("Asking the endpoint for its models", () => listModels(ctx.system.fetch, api, key), (r) => (r.ok ? `${r.models.length} models listed.` : "No model list."));
    let models: string[];
    let vision: string[];
    const nowText = modelNames(ctx.env, "MODELS");
    const nowVision = modelNames(ctx.env, "VISION_MODELS");
    if (listed.ok && listed.models.length) {
      const opts: Choice<string>[] = listed.models.map((m) => ({ value: m, label: m }));
      const main = await p.select({ message: "Main model (reads pages and fills forms)", options: opts, initial: listed.models.includes(nowText[0] ?? "") ? nowText[0] : undefined });
      const fallbacks = await p.multiselect({
        message: "Fallbacks, used when the main model fails (optional)",
        options: opts.filter((o) => o.value !== main),
        initial: nowText.slice(1).filter((m) => listed.models.includes(m)),
      });
      models = [main, ...fallbacks];
      const v = await p.select({
        message: "Model for screenshots (must accept images)",
        options: [...opts, { value: "", label: "None", hint: "screenshots are not read" }],
        initial: listed.models.includes(nowVision[0] ?? "") ? nowVision[0] : "",
      });
      vision = v ? [v] : [];
    } else {
      if (!listed.ok) p.log("warn", `${listed.error}. Type the model names instead.`);
      const list = (v: string) => v.split(",").map((s) => s.trim()).filter(Boolean);
      models = list(await p.text({ message: "Model names, best first, comma-separated", initial: nowText.join(",") || undefined }));
      vision = list(await p.text({ message: "Model for screenshots (accepts images)", optional: true, initial: nowVision.join(",") || undefined }));
    }
    if (local) {
      const context = await localContext(ctx.system.fetch, api, models[0]!);
      const warning = contextWarning(context, models[0]!);
      if (warning) p.log("warn", warning);
      else if (context.tokens !== null) p.log("success", `${models[0]} runs with a context of ${context.tokens} tokens.`);
    }
    const ping = await p.spin(`Calling ${models[0]}`, () => pingModel(ctx.system.fetch, api, key, models[0]!), (r) => (r.ok ? `${models[0]} answered in ${(r.ms / 1000).toFixed(1)} s.` : `${models[0]} did not answer.`));
    if (!ping.ok) {
      p.log("error", ping.error);
      const next = await p.select({
        message: "What now?",
        options: [
          { value: "again", label: "Change the settings" },
          { value: "keep", label: "Save them anyway", hint: "doctor checks again later" },
        ],
      });
      if (next === "again") continue;
    }
    saveEnv(w, {
      AUTOPILOT_MODEL_API: api,
      AUTOPILOT_MODEL_MODELS: models.join(","),
      AUTOPILOT_MODEL_VISION_MODELS: vision.length ? vision.join(",") : null,
      // The settings' older names, so the new ones are the only ones left in autopilot.env.
      AUTOPILOT_LISA_API: null,
      AUTOPILOT_LISA_MODELS: null,
      AUTOPILOT_LISA_VISION_MODELS: null,
    });
    return;
  }
}

// --- 8. Portal passwords -------------------------------------------------------------------
