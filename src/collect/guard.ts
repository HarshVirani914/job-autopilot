// The leak check the scheduled collection runs on its set before uploading it: the
// set must hold only normalised public posting data, no secret and none of the
// user's personal data.
//
// Personal data is recognised by keyed hash, so the repository never holds it in a
// form anyone can check guesses against: collection-guard.json lists HMAC-SHA256
// values of the user's email, phone, full name, street and profile handles, built from
// their profile with `npm run collect -- guard`. The check hashes every email address,
// phone-like number and run of one to four words in the set with the same key and
// fails on a match. Settings: see docs/reference.md.

import { createHmac } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

import { parse } from "yaml";
import { z } from "zod";

import { collectedSetSchema } from "./set.ts";

export const GUARD_VERSION = 2;

export interface Guard {
  version: typeof GUARD_VERSION;
  /** Keyed hashes of personal terms, each "kind:normalised term". */
  hmacSha256: string[];
}

const guardSchema = z
  .object({ version: z.literal(GUARD_VERSION), hmacSha256: z.array(z.string().regex(/^[0-9a-f]{64}$/)) })
  .strict();

/** The guard key's shortest length, so the keyed hashes cannot be brute-forced. */
export const GUARD_KEY_MIN_LENGTH = 32;

export class GuardKeyError extends Error {}

type Hash = (text: string) => string;

function keyedHash(key: string): Hash {
  if (key.length < GUARD_KEY_MIN_LENGTH) {
    throw new GuardKeyError(`The guard key must be at least ${GUARD_KEY_MIN_LENGTH} characters long.`);
  }
  return (text) => createHmac("sha256", key).update(text).digest("hex");
}

/** Word runs up to this long are hashed, so a term may have at most this many words. */
const MAX_WORDS = 4;
/** Phone numbers compare on their last digits, so +49 151… and 0151… match. */
const PHONE_DIGITS = 9;

const SECRETS: { name: string; pattern: RegExp }[] = [
  { name: "GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/ },
  { name: "AWS access key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "private key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "API key (sk-)", pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}/ },
  { name: "Slack token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "bearer token", pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{30,}=*/ },
];

function words(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function emails(text: string): string[] {
  return (text.normalize("NFKC").match(/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu) ?? []).map((e) => e.toLowerCase());
}

function phones(text: string): string[] {
  const out: string[] = [];
  for (const run of text.match(/\+?\d[\d\s()./-]{6,}\d/g) ?? []) {
    const digits = run.replace(/\D/g, "");
    if (digits.length >= PHONE_DIGITS) out.push(digits.slice(-PHONE_DIGITS));
  }
  return out;
}

/** The keyed hashes of the personal terms a profile names, to commit as collection-guard.json. */
export function guardFromProfile(profilePath: string, key: string): Guard {
  const sha256 = keyedHash(key);
  const doc = (parse(readFileSync(profilePath, "utf8")) ?? {}) as Record<string, unknown>;
  const at = (...path: string[]): string => {
    let node: unknown = doc;
    for (const key of path) node = node !== null && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined;
    return typeof node === "string" ? node.trim() : "";
  };
  const hashes = new Set<string>();
  const email = at("personal", "email");
  if (email !== "") hashes.add(sha256(`email:${email.toLowerCase()}`));
  const phone = at("personal", "phone", "e164").replace(/\D/g, "");
  if (phone.length >= PHONE_DIGITS) hashes.add(sha256(`phone:${phone.slice(-PHONE_DIGITS)}`));
  const terms = [
    at("personal", "full_name"),
    at("application_details", "address", "street"),
    at("personal", "links", "linkedin", "handle"),
    at("personal", "links", "github", "handle"),
  ];
  for (const term of terms) {
    const w = words(term);
    if (w.length === 0) continue;
    if (w.length > MAX_WORDS) throw new Error(`The profile term "${term.slice(0, 3)}…" has more than ${MAX_WORDS} words; the check cannot find it.`);
    hashes.add(sha256(`words:${w.join(" ")}`));
  }
  if (hashes.size === 0) throw new Error(`${profilePath} names no email, phone, full name, street or handle to guard.`);
  return { version: GUARD_VERSION, hmacSha256: [...hashes].sort() };
}

/** Reads a guard file; throws when it is missing or does not match the guard schema. */
export function readGuard(path: string): Guard {
  return guardSchema.parse(JSON.parse(readFileSync(path, "utf8"))) as Guard;
}

/** Writes the guard as pretty JSON. */
export function writeGuard(path: string, guard: Guard): void {
  writeFileSync(path, `${JSON.stringify(guard, null, 2)}\n`);
}

/**
 * What is wrong with a parsed set file: fields outside the set's schema, secrets, and
 * personal terms the guard lists (hashed with the key it was built with). Empty when
 * the set may be uploaded.
 */
export function checkSet(doc: unknown, guard: Guard, key: string): string[] {
  const sha256 = keyedHash(key);
  const parsed = collectedSetSchema.safeParse(doc);
  if (!parsed.success) {
    return parsed.error.issues.slice(0, 20).map((i) => `not a collected set: ${i.path.join(".") || "(root)"}: ${i.message}`);
  }
  const personal = new Set(guard.hmacSha256);
  const problems: string[] = [];
  const scan = (where: string, text: string): void => {
    for (const { name, pattern } of SECRETS) if (pattern.test(text)) problems.push(`${where}: looks like a ${name}`);
    for (const e of emails(text)) if (personal.has(sha256(`email:${e}`))) problems.push(`${where}: names the user's email address`);
    for (const p of phones(text)) if (personal.has(sha256(`phone:${p}`))) problems.push(`${where}: names the user's phone number`);
    const w = words(text);
    for (let i = 0; i < w.length; i++) {
      for (let n = 1; n <= MAX_WORDS && i + n <= w.length; n++) {
        if (personal.has(sha256(`words:${w.slice(i, i + n).join(" ")}`))) {
          problems.push(`${where}: names a personal term of the user's (words ${i + 1}–${i + n})`);
        }
      }
    }
  };
  const set = parsed.data;
  for (const b of set.boards) {
    const board = `${b.system} board ${b.board}`;
    scan(board, [b.board, b.company ?? "", b.error ?? ""].join("\n"));
    for (const r of b.rejected) scan(`${board}, rejected entry`, `${r.entry}\n${r.reason}`);
    for (const p of b.postings) {
      scan(`${board}, posting ${p.id}`, [p.sourceId, p.board, p.company, p.title, p.location, p.description, p.applyUrl].join("\n"));
    }
  }
  for (const d of set.discovered) scan(`discovered ${d.system} board ${d.board}`, `${d.board}\n${d.company ?? ""}`);
  return problems;
}
