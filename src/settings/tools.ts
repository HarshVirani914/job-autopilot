// The settings tool: an agent may read the settings, never change them. A run's caps, pacing, model
// and secrets are the user's to set in the dashboard, and an agent that could raise its own caps
// or swap its own model would make them no limits at all. Owns the one read-only tool; the store is store.ts.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { StateError } from "../pipeline/store.ts";
import { guarded, result } from "../pipeline/tools/shared.ts";
import { TOPICS } from "./definitions.ts";
import type { Settings } from "./store.ts";

export function registerSettingsTools(server: McpServer, settings: Settings | null): void {
  server.registerTool(
    "get_settings",
    {
      title: "Read the settings",
      description:
        "Read the settings the user has made in Otium's dashboard (titles, places, job boards, scoring, caps, pacing, notifications, the model and mailbox choices), each with its value, its default and whether the user set it. READ-ONLY, and meant to be: you cannot change a setting, and you must not try to work around a cap, a pause or the model you were given by any other means. Your own caps, pacing, model and secrets are the user's to change, in the dashboard (Settings) or with otium settings; if one stands in your way, flag the job or tell the user and go on. Secrets (the model key, the mailbox password, the vault key, the pipeline token) are in the Keychain, not here. Give topic to read one group, or key for one setting or a prefix such as pipeline.caps.",
      inputSchema: {
        topic: z.enum(TOPICS).optional().describe("One group of settings, for example Caps and pacing."),
        key: z.string().min(1).optional().describe("One setting's key, or the start of several, for example search.batch_size or pipeline.caps."),
      },
      outputSchema: {
        settings: z.array(z.object({ key: z.string(), topic: z.string(), label: z.string(), value: z.unknown(), default: z.unknown(), setByUser: z.boolean() })),
        readOnly: z.literal(true),
      },
    },
    ({ topic, key }) =>
      guarded(() => {
        if (!settings) throw new StateError("The settings are not available to this server.");
        const found = settings
          .list()
          .filter((s) => (topic === undefined || s.def.topic === topic) && (key === undefined || s.def.key.startsWith(key)))
          .map((s) => ({ key: s.def.key, topic: s.def.topic, label: s.def.label, value: s.value, default: s.def.default, setByUser: s.isSet }));
        if (found.length === 0) throw new StateError(key ? `No setting matches ${key}.` : "No setting matches.");
        return result({ settings: found, readOnly: true });
      }),
  );
}
