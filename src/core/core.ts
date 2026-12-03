// The core behind one seam: open it over a user data directory, list its commands and
// give one. Owns checking who may give a command, checking its input and running it; every
// surface goes through here, so none can check differently.

import type { EasyApplyHold } from "../boards/guard.ts";
import { easyApplyHold } from "./easy-apply.ts";
import type { Mailbox } from "./replies.ts";
import { z } from "zod";

import type { Vault } from "../accounts/vault.ts";
import type { PageBrowser } from "../applying/page.ts";
import type { Command } from "./command.ts";
import { COMMANDS } from "./commands.ts";
import { openCoreDatabase, transaction } from "./db.ts";
import type { ModelWatch } from "./model-watch.ts";
import type { Notify } from "./notices.ts";
import { orchestrate } from "./orchestrator.ts";
import type { Who } from "./events.ts";
import { Refusal } from "./refusal.ts";
import { latestRun, type Change, type Run } from "./runs.ts";

export { Refusal } from "./refusal.ts";
export type { Who } from "./events.ts";
export type { ModelWatch } from "./model-watch.ts";
export type { CoreNotice, NoticeJob, Notify } from "./notices.ts";

export interface Described {
  name: string;
  title: string;
  description: string;
  changes: boolean;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
}

export interface Core {
  /** The commands `who` may give, as every surface publishes them. */
  commands(who: Who): Described[];
  /** Carries out a command; rejects with Refusal when it is unknown, not theirs to give, wrongly asked or not possible now. */
  give(name: string, input: unknown, who: Who): Promise<Record<string, unknown>>;
  /** The newest run, or null before the first. */
  latestRun(): Run | null;
  /** The Easy Apply an agent has in hand, for the browser guard; null otherwise. */
  easyApplyHold(): EasyApplyHold | null;
  /** Starts the orchestrator, which does the open run's work; the function returned halts it. One process only. */
  orchestrate(everyMs: number): () => Promise<void>;
  close(): void;
}

const may = (c: Command, who: Who): boolean => c.givenBy === "both" || c.givenBy === (who.startsWith("agent:") ? "agent" : "user");

const schema = (s: z.ZodType, io: "input" | "output"): Record<string, unknown> => z.toJSONSchema(s, { io });

export interface CoreOptions {
  /** The state database: the pacing counts, and the run history of older releases, which the ledger imports. */
  stateDb?: string;
  /** What preflight reads settings the store does not hold from; the process's own unless given. */
  env?: Record<string, string | undefined>;
  /** Where `otium login` stores the portals' sessions. */
  boardSessions?: string;
  /** The collected set a run takes boards from. */
  collected?: string;
  /** The agent's browser session, which the proof of a submission is read from; only the service that proxies it has one. */
  browser?: PageBrowser | undefined;
  /** The mailbox replies are read from; only the service that has its password gives one. */
  mail?: Mailbox | undefined;
  /** The portals' passwords; only the service that has the vault's key gives them. */
  vault?: Vault | undefined;
  /** Whether the model answers; without it a run is never paused. */
  model?: ModelWatch | undefined;
  /** Where the user is told what happens while they are away; only the process that orchestrates gives one. */
  notify?: Notify | undefined;
}

/** Opens the core over a user data directory; `now` is the clock events and runs are stamped with. */
export function openCore(dataDir: string, now: () => Date = () => new Date(), options: CoreOptions = {}): Core {
  const places = {
    dataDir,
    stateDb: options.stateDb ?? "runs/state.db",
    env: options.env ?? process.env,
    sessionsPath: options.boardSessions ?? "runs/board-sessions.json",
    collectedPath: options.collected ?? "runs/collected/collected.json.gz",
    browser: options.browser,
    mail: options.mail,
    accounts: options.vault ? { vault: options.vault, mail: options.mail } : undefined,
  };
  const db = openCoreDatabase(dataDir);
  return {
    commands: (who) =>
      COMMANDS.filter((c) => may(c, who)).map((c) => ({
        name: c.name,
        title: c.title,
        description: c.description,
        changes: c.changes,
        input: schema(c.input, "input"),
        output: schema(c.output, "output"),
      })),
    async give(name, input, who) {
      const command = COMMANDS.find((c) => c.name === name);
      if (!command) throw new Refusal(`There is no command ${name}.`);
      if (!may(command, who)) throw new Refusal(`${name} is not yours to give.`);
      const parsed = command.input.safeParse(input ?? {});
      if (!parsed.success) throw new Refusal(`${name}: ${parsed.error.issues.map(problem).join("; ")}`);
      const value = parsed.data as never;
      if (!command.changes) return command.output.parse(command.handle(db, value, places, now()));
      const why = (parsed.data as { reason?: string }).reason ?? "no reason given";
      const at = now();
      const change = (when: Date): Change => ({ db, who, reason: why, at: when.toISOString() });
      if ("work" in command) {
        command.ready?.(places);
        const started = transaction(db, () => command.start(change(at), value, places)) as never;
        const result = (await command.work(started, places)) as never;
        return transaction(db, () => command.output.parse(command.finish(change(now()), value, started, result)));
      }
      const before = command.before?.(places, at) as never;
      return transaction(db, () => command.output.parse(command.handle(change(at), value, before)));
    },
    latestRun: () => latestRun(db),
    easyApplyHold: () => easyApplyHold(db, places.env["AUTOPILOT_STAGING"] || "runs/staging"),
    orchestrate: (everyMs) => orchestrate(db, places, now, everyMs, options.model, options.mail, options.notify),
    close: () => db.close(),
  };
}

function problem(issue: z.core.$ZodIssue): string {
  if (issue.code === "unrecognized_keys") return `unknown input: ${issue.keys.join(", ")}`;
  return issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message;
}
