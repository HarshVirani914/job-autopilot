// `otium <command>`: the commands from the terminal, generated from the command list. Inputs are
// flags (--dry-run, --reason "why", a list as JSON); results are text on a terminal and JSON in a
// pipe or with --json; a refusal goes to stderr with exit 1. Owns turning words into input and back.

import { nearest, readable } from "../cli/readable.ts";
import { Refusal, type Core, type Described } from "./core.ts";

/** Runs `otium <command> ...`, or `otium commands`; returns the exit code. */
export async function runCoreCli(args: string[], core: Core, out: (line: string) => void, err: (line: string) => void, { tty = false } = {}): Promise<number> {
  const [name, ...rest] = args.filter((a) => a !== "--json");
  const text = tty && !args.includes("--json");
  const commands = core.commands("cli");
  if (name === "commands") {
    out(text ? commands.map((c) => `${c.name.padEnd(24)}${c.title}`).join("\n") : JSON.stringify({ commands }));
    return 0;
  }
  const command = commands.find((c) => c.name === name);
  if (command && rest.includes("--help")) {
    out(usage(command));
    return 0;
  }
  const input = name === undefined ? null : inputFrom(rest, command);
  if (name === undefined || input === null) {
    const meant = name === undefined || command ? null : nearest(name, commands.map((c) => c.name));
    err(`${meant ? `Did you mean ${meant}?\n` : ""}otium commands | COMMAND [--input value ...]\nCommands: ${commands.map((c) => c.name).join(", ")}`);
    return 2;
  }
  try {
    const answer = await core.give(name, input, "cli");
    out(text ? readable(answer) : JSON.stringify(answer));
    return 0;
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    err(error.message);
    return 1;
  }
}

/** What `otium <command> --help` prints: what it does and the flags it takes. */
function usage(command: Described): string {
  const properties = (command.input["properties"] ?? {}) as Record<string, { type?: string }>;
  const required = new Set((command.input["required"] ?? []) as string[]);
  const flags = Object.entries(properties).map(([key, p]) => `  --${key.replaceAll("_", "-")}${p.type === "boolean" ? "" : " <value>"}${required.has(key) ? "  (needed)" : ""}`);
  return [`otium ${command.name}`, command.description, ...flags].join("\n");
}

/** A list or object given as JSON; anything else is passed on, for the core to refuse. */
function fromJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** The flags as an input object, or null for a word that is no flag. A value the input does not expect is passed on, for the core to refuse. */
function inputFrom(words: string[], command: Described | undefined): Record<string, unknown> | null {
  const properties = (command?.input["properties"] ?? {}) as Record<string, { type?: string }>;
  const input: Record<string, unknown> = {};
  for (let i = 0; i < words.length; i++) {
    const flag = /^--([^=]+)(?:=(.*))?$/s.exec(words[i] as string);
    if (!flag) return null;
    const key = (flag[1] as string).replaceAll("-", "_");
    const isSwitch = properties[key]?.type === "boolean";
    const next = words[i + 1];
    const value = flag[2] ?? (!isSwitch && next !== undefined && !next.startsWith("--") ? words[++i] : "true");
    // Only a switch, or a flag the command does not have, reads true and false as booleans.
    const type = properties[key]?.type;
    if (type === "array" || type === "object") input[key] = fromJson(value as string);
    else if ((type === "integer" || type === "number") && value !== undefined && /^-?\d+(\.\d+)?$/.test(value)) input[key] = Number(value);
    else input[key] = (isSwitch || !properties[key]) && (value === "true" || value === "false") ? value === "true" : value;
  }
  return input;
}
