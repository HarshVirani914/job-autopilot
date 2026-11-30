// The company registry tools: import the lists, validate boards, read the registry.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { importRegistry, validateRegistry } from "../../discovery/registry-ops.ts";
import { BOARD_STATUSES, BOARD_SYSTEMS, REGISTRY_SOURCES } from "../../discovery/registry.ts";
import { guarded, guardedAsync, result } from "./shared.ts";
import type { ToolDeps } from "./deps.ts";

const registryEntryShape = {
  system: z.enum(BOARD_SYSTEMS),
  board: z.string(),
  company: z.string().nullable(),
  sources: z.array(z.enum(REGISTRY_SOURCES)),
  status: z.enum(BOARD_STATUSES),
  misses: z.number().int(),
  checkedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  addedAt: z.string(),
  discoveredFrom: z.string().nullable(),
};

const countsShape = z.object({
  total: z.number().int(),
  status: z.record(z.string(), z.number().int()),
  source: z.record(z.string(), z.number().int()),
});

const importOutput = {
  lists: z.array(
    z.object({
      source: z.enum(REGISTRY_SOURCES),
      entries: z.number().int(),
      added: z.number().int(),
      dropped: z.number().int(),
      rejected: z.number().int(),
      rejectedSample: z.array(z.object({ entry: z.string(), reason: z.string() })),
    }),
  ),
  counts: countsShape,
};

const validationOutput = {
  checked: z.array(z.object({ ...registryEntryShape, error: z.string().nullable() })),
  unknown: z.array(z.object({ system: z.enum(BOARD_SYSTEMS), board: z.string() })),
  counts: countsShape,
};

const registryOutput = {
  counts: countsShape,
  entries: z.array(z.object(registryEntryShape)),
};

/** Registers the tools that import, validate and read the company registry. */
export function registerRegistryTools(server: McpServer, deps: ToolDeps): void {
  const { store, discovery, limiters } = deps;
  server.registerTool(
    "import_registry",
    {
      title: "Import registry",
      description:
        "Read the company registry's lists into it: the vendored seed lists (work-in-germany's config.yml and ats-scrapers' CSVs under registry/seeds) and companies.yml, the companies the user adds by hand (source manual). Each board records every list that names it; a board a list no longer names loses that source, and one left with no source is removed. Entries naming no board an adapter can read are counted as rejected. Works with or without a run.",
      outputSchema: importOutput,
    },
    () => guarded(() => result({ lists: importRegistry(store, discovery), counts: store.registry.registryCounts() })),
  );

  server.registerTool(
    "validate_registry",
    {
      title: "Validate registry",
      description:
        "Read registry boards to see whether they still answer: the given boards, or up to limit (default validate_limit in the search settings) of those due, never read first, then the longest unread. A board that answers is live; one not found (404) is dead, and pruned once it was not found on prune_after (the search settings, default 3) separate days in a row. A pruned board is kept but no longer read by discovery or validated unless include_pruned is set; a later read that answers makes it live again. A failed read other than a 404 (bot wall, timeout) leaves the status as it was. Discovery's own board reads count as validation too. SmartRecruiters and Workday boards are read one listing page deep. Works with or without a run; while a run is running it shares that run's limiter.",
      inputSchema: {
        limit: z.number().int().min(1).optional(),
        system: z.enum(BOARD_SYSTEMS).optional(),
        source: z.enum(REGISTRY_SOURCES).optional().describe("Only boards a list of this source names."),
        include_pruned: z.boolean().default(false),
        boards: z
          .array(z.object({ system: z.enum(BOARD_SYSTEMS), board: z.string().min(1) }))
          .min(1)
          .optional()
          .describe("Validate exactly these registry boards (pruned ones included)."),
      },
      outputSchema: validationOutput,
    },
    async ({ limit, system, source, include_pruned, boards }) =>
      guardedAsync(async () => {
        const filter = { ...(system === undefined ? {} : { system }), ...(source === undefined ? {} : { source }) };
        const report = await validateRegistry(store, discovery, limiters, {
          ...(limit === undefined ? {} : { limit }),
          ...(boards === undefined ? {} : { boards }),
          filter,
          includePruned: include_pruned,
        });
        return result({ ...report, counts: store.registry.registryCounts() });
      }),
  );

  server.registerTool(
    "get_registry",
    {
      title: "Get registry",
      description:
        "Read the company registry: counts per status and per source, and the entries matching the filters (up to limit, default 100), each with its board, company, the lists that name it, status (unchecked, live, dead, pruned), misses and last read. run_discovery reads, besides the search settings' sources, the registry boards with source manual or discovered that are not pruned.",
      inputSchema: {
        system: z.enum(BOARD_SYSTEMS).optional(),
        source: z.enum(REGISTRY_SOURCES).optional(),
        status: z.enum(BOARD_STATUSES).optional(),
        limit: z.number().int().min(1).default(100),
      },
      outputSchema: registryOutput,
      annotations: { readOnlyHint: true },
    },
    ({ system, source, status, limit }) =>
      guarded(() => {
        const filter = {
          ...(system === undefined ? {} : { system }),
          ...(source === undefined ? {} : { source }),
          ...(status === undefined ? {} : { status }),
        };
        return result({ counts: store.registry.registryCounts(filter), entries: store.registry.registryEntries(filter, limit) });
      }),
  );
}