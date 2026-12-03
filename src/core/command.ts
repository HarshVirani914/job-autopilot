// What a command is: its shape and the helpers that make one. Owns the three kinds (one that
// changes state, one that only reads, one with slow work between two changes); the commands
// themselves are listed elsewhere.

import type { Vault } from "../accounts/vault.ts";
import type { Mailbox } from "./replies.ts";
import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";

import type { PageBrowser } from "../applying/page.ts";
import type { Change } from "./runs.ts";
import type { SourcingPlaces } from "./sourcing.ts";

/** Where the files a command reads outside the core's tables are, and the agent's browser. */
export type Places = SourcingPlaces & {
  browser?: PageBrowser | undefined;
  /** The portals' passwords and the mailbox their verification mail comes to; only the service has them. */
  accounts?: { vault: Vault; mail: Mailbox | undefined } | undefined;
  /** The mailbox employer mail is read from, where the process has one. */
  mail?: Mailbox | undefined;
};

/** The user's surfaces (dashboard, CLI), agents, or both. */
export type GivenBy = "user" | "agent" | "both";

export interface Definition {
  name: string;
  title: string;
  description: string;
  givenBy: GivenBy;
  input: z.ZodObject;
  output: z.ZodObject;
}

export type Command = Definition &
  (
    | { changes: true; before?(places: Places, now: Date): unknown; handle(change: Change, input: never, before: never): object }
    | { changes: false; handle(db: DatabaseSync, input: never, places: Places, now: Date): object }
    | {
        changes: true;
        ready?(places: Places): void;
        start(change: Change, input: never, places: Places): unknown;
        work(started: never, places: Places): Promise<unknown>;
        finish(change: Change, input: never, started: never, result: never): object;
      }
  );

/** A command that changes state: its handler runs in one transaction and appends the event. */
export function changing<I extends z.ZodObject, B = void>(
  c: Omit<Definition, "input"> & {
    input: I;
    /** Work done before the transaction opens, for what must not run inside it; its result reaches the handler. */
    before?(places: Places, now: Date): B;
    handle(change: Change, input: z.output<I>, before: B): object;
  },
): Command {
  return { ...c, changes: true };
}

/** A command that only reads. */
export function reading<I extends z.ZodObject>(
  c: Omit<Definition, "input"> & { input: I; handle(db: DatabaseSync, input: z.output<I>, places: Places, now: Date): object },
): Command {
  return { ...c, changes: false };
}

/**
 * A command with work too slow for a transaction: `start` checks and records that it begins,
 * `work` runs outside any transaction, and `finish` records the result, refusing when the
 * state `start` saw no longer holds.
 */
export function working<I extends z.ZodObject, S, R>(
  c: Omit<Definition, "input"> & {
    input: I;
    /** Work done before the first transaction opens, for what must not run inside it. */
    ready?(places: Places): void;
    start(change: Change, input: z.output<I>, places: Places): S;
    work(started: S, places: Places): Promise<R>;
    finish(change: Change, input: z.output<I>, started: S, result: R): object;
  },
): Command {
  return { ...c, changes: true };
}
