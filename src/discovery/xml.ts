// A small XML reader for the job feeds discovery reads (Personio). It builds the
// element tree with each element's own text; attributes, comments, processing
// instructions and the doctype are skipped, since the feeds carry nothing in them.

import { decodeEntities } from "./text.ts";

export interface XmlElement {
  name: string;
  children: XmlElement[];
  /** The element's own text: character data with entities decoded, CDATA as written. */
  text: string;
}

const TOKEN =
  /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/([^\s>]+)\s*>|<([^\s>/!?]+)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>|([^<]+)/gi;

/** The root element, or null when the text is not one well-formed element tree. */
export function parseXml(source: string): XmlElement | null {
  let root: XmlElement | null = null;
  const open: XmlElement[] = [];
  let end = 0;

  for (const m of source.matchAll(TOKEN)) {
    if (m.index !== end) return null;
    end = m.index + m[0].length;
    const [, cdata, closing, opening, , selfClosing, chars] = m;
    const current = open.at(-1);
    if (cdata !== undefined) {
      if (!current) return null;
      current.text += cdata;
    } else if (chars !== undefined) {
      if (current) current.text += decodeEntities(chars);
      else if (chars.trim() !== "") return null;
    } else if (opening !== undefined) {
      const element: XmlElement = { name: opening, children: [], text: "" };
      if (current) current.children.push(element);
      else if (root === null) root = element;
      else return null;
      if (selfClosing !== "/") open.push(element);
    } else if (closing !== undefined) {
      if (open.pop()?.name !== closing) return null;
    }
  }
  return end === source.length && open.length === 0 ? root : null;
}

/** The child elements called `name`, in document order. */
export function childrenOf(element: XmlElement | undefined, name: string): XmlElement[] {
  return element?.children.filter((c) => c.name === name) ?? [];
}

/** The trimmed text of the first child called `name`, or null when there is none or it is empty. */
export function childText(element: XmlElement, name: string): string | null {
  const value = childrenOf(element, name)[0]?.text.trim();
  return value === undefined || value === "" ? null : value;
}
