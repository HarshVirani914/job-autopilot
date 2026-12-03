// The terminal around a session: reading lines with Tab completion, telling news above the
// prompt while the user types, and lending the terminal to a program the session starts.

import { createInterface } from "node:readline";

import { errorMessage } from "../util/error.ts";
import { createSession, type SessionDeps } from "./session.ts";

const NEWS_EVERY_MS = 3000;

/** Runs a session on this terminal until the user leaves; returns the exit code. */
export async function runSession(deps: SessionDeps): Promise<number> {
  const { stdin, stdout } = process;
  let busy = true;
  const session = createSession({
    ...deps,
    async launch(args) {
      // The program gets an ordinary terminal, and its Ctrl-C must not end the session.
      const ignore = (): void => {};
      process.on("SIGINT", ignore);
      stdin.setRawMode(false);
      try {
        return await deps.launch(args);
      } finally {
        stdin.setRawMode(true);
        process.off("SIGINT", ignore);
      }
    },
  });
  stdout.write(`${await session.screen()}\n\n`);
  const rl = createInterface({ input: stdin, output: stdout, prompt: "› ", completer: (partial: string) => session.complete(partial) });
  const say = (text: string): void => void (text && stdout.write(`${text.replace(/\n$/, "")}\n\n`));
  let closed = false;
  let work: Promise<void> = Promise.resolve();
  const timer = setInterval(() => {
    if (busy) return;
    session.news().then(
      (news) => {
        if (news === null || busy || closed) return;
        stdout.write("\r\x1b[K");
        say(news);
        rl.prompt(true);
      },
      // A read that fails here is tried again; a lasting fault shows on the next typed line.
      () => {},
    );
  }, NEWS_EVERY_MS);
  return new Promise((resolve) => {
    rl.on("line", (input) => {
      work = work.then(async () => {
        if (closed) return;
        busy = true;
        rl.pause();
        try {
          const answer = await session.line(input);
          say(answer.text);
          if (answer.quit) return rl.close();
        } catch (error) {
          say(`otium: ${errorMessage(error)}`);
        }
        busy = false;
        if (!closed) {
          rl.resume();
          rl.prompt();
        }
      });
    });
    rl.on("close", () => {
      closed = true;
      clearInterval(timer);
      void work.then(() => resolve(0));
    });
    busy = false;
    rl.prompt();
  });
}
