// The questions `otium init` asks, behind one small seam: the terminal adapter
// uses Clack (MIT), the tests a scripted one. A cancelled prompt (Ctrl-C, Esc) throws
// Cancelled, so the wizard stops where it is; every step already finished is saved.

import * as clack from "@clack/prompts";
import { errorMessage } from "../util/error.ts";

export class Cancelled extends Error {
  constructor() {
    super("Setup cancelled.");
  }
}

export interface Choice<T extends string> {
  value: T;
  label: string;
  hint?: string;
}

export interface Prompter {
  intro(title: string): void;
  outro(message: string): void;
  /** A boxed note: what a step does, or what the user does next. */
  note(message: string, title?: string): void;
  /** One line in the log: info, success, warning or error. */
  log(kind: "info" | "success" | "warn" | "error", message: string): void;
  /** A small heading for a group of questions inside a step. */
  section(title: string): void;
  /** A heading for the next step, numbered by the wizard. */
  step(title: string): void;
  text(o: { message: string; initial?: string; placeholder?: string; optional?: boolean; validate?: (v: string) => string | undefined }): Promise<string>;
  /** Masked input: the value is never echoed or kept in scrollback. */
  secret(o: { message: string; validate?: (v: string) => string | undefined }): Promise<string>;
  select<T extends string>(o: { message: string; options: Choice<T>[]; initial?: T }): Promise<T>;
  multiselect<T extends string>(o: { message: string; options: Choice<T>[]; initial?: T[]; required?: boolean }): Promise<T[]>;
  confirm(o: { message: string; initial?: boolean }): Promise<boolean>;
  /** Runs `work` behind a spinner; the spinner ends with the returned line. */
  spin<R>(message: string, work: () => Promise<R>, done: (r: R) => string): Promise<R>;
}

function answer<T>(value: T): Exclude<T, symbol> {
  if (clack.isCancel(value)) throw new Cancelled();
  return value as Exclude<T, symbol>;
}

/** The terminal prompter; a cancelled prompt throws Cancelled. */
export function clackPrompter(): Prompter {
  let n = 0;
  return {
    intro: (title) => clack.intro(title),
    outro: (message) => clack.outro(message),
    note: (message, title) => clack.note(message, title),
    log: (kind, message) => clack.log[kind === "warn" ? "warn" : kind](message),
    step: (title) => clack.log.step(`${++n}. ${title}`),
    section: (title) => clack.log.message(`\x1b[1m${title}\x1b[0m`),
    async text(o) {
      const value = answer(
        await clack.text({
          message: o.message,
          initialValue: o.initial,
          placeholder: o.placeholder,
          validate: (v) => {
            const s = (v ?? "").trim();
            if (!s && !o.optional) return "Required.";
            return s ? o.validate?.(s) : undefined;
          },
        }),
      );
      return (value ?? "").trim();
    },
    async secret(o) {
      return answer(
        await clack.password({ message: o.message, validate: (v) => (!v ? "Required." : o.validate?.(v)) }),
      );
    },
    async select(o) {
      return answer(await clack.select({ message: o.message, options: o.options as clack.Option<typeof o.options[number]["value"]>[], initialValue: o.initial }));
    },
    async multiselect(o) {
      return answer(
        await clack.multiselect({ message: o.message, options: o.options as clack.Option<typeof o.options[number]["value"]>[], initialValues: o.initial, required: o.required ?? false }),
      );
    },
    async confirm(o) {
      return answer(await clack.confirm({ message: o.message, initialValue: o.initial ?? true }));
    },
    async spin(message, work, done) {
      const s = clack.spinner();
      s.start(message);
      try {
        const r = await work();
        s.stop(done(r));
        return r;
      } catch (error) {
        s.error(errorMessage(error));
        throw error;
      }
    },
  };
}
