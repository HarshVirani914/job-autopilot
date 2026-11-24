// Reads and edits the user's YAML files in place: comments, order and every key the
// wizard does not touch are kept.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isMap, isScalar, parseDocument, type Document } from "yaml";

export class YamlFile {
  readonly path: string;
  readonly doc: Document;

  constructor(path: string) {
    this.path = path;
    this.doc = parseDocument(existsSync(path) ? readFileSync(path, "utf8") : "");
    if (this.doc.errors.length) throw new Error(`${path}: ${this.doc.errors[0]?.message}`);
  }

  get(path: (string | number)[]): unknown {
    const v = this.doc.getIn(path);
    return isScalar(v) ? v.value : v;
  }

  str(path: string[]): string {
    const v = this.get(path);
    return typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
  }

  set(path: string[], value: unknown): void {
    this.doc.setIn(path, value);
  }

  save(): void {
    writeFileSync(this.path, this.doc.toString({ lineWidth: 0 }));
  }

  /** The dotted paths under `path` whose value is empty ("" or null). */
  emptyFields(path: string[]): string[] {
    const out: string[] = [];
    const walk = (node: unknown, at: string[]) => {
      if (isMap(node)) {
        for (const pair of node.items) walk(pair.value, [...at, String(isScalar(pair.key) ? pair.key.value : pair.key)]);
      } else {
        const v = isScalar(node) ? node.value : node;
        if (v === null || v === undefined || v === "") out.push(at.join("."));
      }
    };
    walk(this.doc.getIn(path, true), []);
    return out;
  }
}

/** The fictional person in examples/user-data. */
export const EXAMPLE_NAME = "Alex Muster";
export const EXAMPLE_ACCOUNT = "jobs@example.com";
