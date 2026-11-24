// A page as Playwright MCP's browser_snapshot describes it (a YAML list, one node per
// element, children nested), read for the browser proxy and the job-board guard.
//
// It is read as YAML, never line by line: the names and texts in it come from the web page,
// and a page that writes "[ref=e11]" or "Page URL: ..." in its text must not become that
// element or that URL.

import { parseAllDocuments } from "yaml";

/** An element with a ref, as the guards judge it. Everything here comes from the page itself. */
export interface PageElement {
  role: string;
  /** The element's accessible name. */
  name: string;
  /**
   * What clicking it would press: a named control's own name and text; for anything else also
   * the text inside it and that of the control around it. Empty when the page gives it none.
   */
  text: string;
  /** The label of the nearest dialog it sits in. */
  dialog: string | null;
  /** Whether it is, holds or belongs to a human check (CAPTCHA). */
  humanCheck: boolean;
}

export interface Page {
  /** Where the tab is; null when not known. */
  url: string | null;
  elements: Map<string, PageElement>;
  /** Whether an unsolved human check (CAPTCHA) shows on the page. */
  humanCheck: boolean;
  /** The answer's text before the tree: open tabs and the page's URL and title. */
  header: string;
  tree: string;
}

export const NO_PAGE: Page = { url: null, elements: new Map(), humanCheck: false, header: "", tree: "" };

const CONTROLS = new Set([
  "button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "checkbox", "radio", "switch", "tab", "option",
  "textbox", "searchbox", "combobox", "slider", "spinbutton", "treeitem",
]);
const FIELDS = new Set(["textbox", "searchbox", "combobox"]);

/** Words of a human check. A long text, a link or a privacy notice with them is not one. */
const HUMAN_CHECK = new RegExp(
  [
    String.raw`captcha`,
    String.raw`\bnot a robot\b`,
    String.raw`kein(e)? roboter`,
    String.raw`\b(verify|verifying|confirm|prove|checking)( that| if| whether)? you('re|’re| are) (a )?human`,
    String.raw`dass sie ein mensch sind`,
    String.raw`ich bin ein mensch`,
    String.raw`sicherheitsabfrage`,
    String.raw`spamschutz`,
    String.raw`quick security check`,
    String.raw`audioversion abspielen`,
    String.raw`select all (images|squares)`,
    String.raw`alle bilder (aus|mit)`,
    String.raw`(characters|text|code|letters) (in|from|shown in) the (image|picture)`,
    String.raw`(zeichen|text|code|buchstaben) (aus|im|in|von) (dem |der )?(bild|grafik)`,
  ].join("|"),
  "i",
);
const NOT_A_CHECK = /protected by|geschützt (durch|von|mit)|privacy|datenschutz|terms of service|nutzungsbedingungen/i;
const CHECK_TEXT_MAX = 160;
/** A frame that is a check as a whole (a checkbox or challenge frame), not a form that holds one. */
const CHECK_FRAME = /not a robot|kein(e)? roboter|you('re|’re| are) (a )?human|select all (images|squares)|alle bilder (aus|mit)/i;
const CHECK_FRAME_MAX_NODES = 120;

interface Node {
  role: string;
  name: string;
  ref: string | null;
  checked: boolean;
  /** Its own text: the value after the colon, text children, a placeholder. */
  own: string[];
  children: Node[];
  parent: Node | null;
  inner: string;
  check: boolean;
}

/** Reads a browser_snapshot answer, or null when it holds no page. */
export function readPage(answer: string): Page | null {
  const match = /^([\s\S]*?)^### Snapshot\r?\n```yaml\r?\n([\s\S]*)\r?\n```/m.exec(answer);
  const header = (match?.[1] ?? answer).trim();
  // Only the Page section names the URL; anything the page wrote comes inside the tree.
  const url = /^### Page\r?\n- Page URL: (\S+)/m.exec(header)?.[1];
  if (url === undefined) return null;
  const tree = match?.[2] ?? "";
  const roots = parseTree(tree);
  const nodes: Node[] = [];
  const walk = (node: Node): void => {
    nodes.push(node);
    node.children.forEach(walk);
    node.inner = squeeze([node.name, ...node.own, ...node.children.map((c) => c.inner)].join(" "));
  };
  roots.forEach(walk);
  const humanCheck = markChecks(nodes);

  const elements = new Map<string, PageElement>();
  for (const node of nodes) {
    if (node.ref === null) continue;
    let text = CONTROLS.has(node.role) && node.name !== "" ? squeeze([node.name, ...node.own].join(" ")) : node.inner;
    let dialog: string | null = null;
    let control: Node | null = null;
    for (let up = node.parent; up; up = up.parent) {
      if (control === null && CONTROLS.has(up.role)) control = up;
      if (dialog === null && (up.role === "dialog" || up.role === "alertdialog")) dialog = up.name;
    }
    if (control) text = squeeze(`${text} ${control.inner}`);
    elements.set(node.ref, { role: node.role, name: node.name, text, dialog, humanCheck: node.check });
  }
  return { url, elements, humanCheck, header, tree };
}

/** The tree's nodes; none when it does not parse (the guards then know no element, and refuse). */
function parseTree(tree: string): Node[] {
  const roots: Node[] = [];
  try {
    // The failsafe schema keeps every scalar the text it is: `: yes` is no boolean.
    for (const doc of parseAllDocuments(tree, { schema: "failsafe", uniqueKeys: false, logLevel: "silent" })) {
      if (doc.errors.length > 0) return [];
      addItems(doc.toJS({ mapAsMap: true }), null, roots);
    }
  } catch {
    return [];
  }
  return roots;
}

function addItems(value: unknown, parent: Node | null, into: Node[]): void {
  if (!Array.isArray(value)) return;
  for (const item of value as unknown[]) {
    const [key, body] = item instanceof Map ? ([...item][0] ?? []) : [item, undefined];
    if (typeof key !== "string") continue;
    if (key === "text" || key === "/placeholder") {
      if (typeof body === "string") parent?.own.push(body);
      continue;
    }
    if (key.startsWith("/")) continue;
    const m = /^([\w-]+)(?:\s+("(?:[^"\\]|\\.)*"))?(.*)$/s.exec(key);
    if (!m) continue;
    const attributes = [...(m[3] ?? "").matchAll(/\[([^\]]+)\]/g)].map((a) => a[1] as string);
    const ref = attributes.find((a) => a.startsWith("ref="))?.slice(4) ?? null;
    const node: Node = {
      role: m[1] as string,
      name: unquote(m[2]),
      ref,
      checked: attributes.includes("checked") || attributes.includes("checked=true"),
      own: [],
      children: [],
      parent,
      inner: "",
      check: false,
    };
    if (typeof body === "string" && body !== "") node.own.push(body);
    into.push(node);
    addItems(body, node, node.children);
  }
}

function unquote(quoted: string | undefined): string {
  if (quoted === undefined) return "";
  try {
    return JSON.parse(quoted) as string;
  } catch {
    return quoted.slice(1, -1);
  }
}

/**
 * Marks what belongs to a human check and says whether one shows: the node that names it,
 * everything inside and around it (a click on a container lands on its middle), the few
 * elements after a check's caption up to its field, and a small frame that is a check.
 */
function markChecks(nodes: Node[]): boolean {
  const named = nodes.filter(
    (n) =>
      n.role !== "link" &&
      !n.checked &&
      [n.name, ...n.own].some((s) => s.length <= CHECK_TEXT_MAX && HUMAN_CHECK.test(s) && !NOT_A_CHECK.test(s)),
  );
  const inside = (node: Node): void => {
    node.check = true;
    node.children.forEach(inside);
  };
  for (const node of named) {
    inside(node);
    for (let up = node.parent; up; up = up.parent) up.check = true;
    if (CONTROLS.has(node.role)) continue;
    const siblings = node.parent?.children ?? [];
    for (const next of siblings.slice(siblings.indexOf(node) + 1, siblings.indexOf(node) + 4)) {
      inside(next);
      if (FIELDS.has(next.role)) break;
    }
  }
  const frames = new Map<string, Node[]>();
  for (const node of nodes) {
    const frame = /^(f\d+)e\d+$/.exec(node.ref ?? "")?.[1];
    if (frame) frames.set(frame, [...(frames.get(frame) ?? []), node]);
  }
  for (const frame of frames.values()) {
    if (frame.length <= CHECK_FRAME_MAX_NODES && frame.some((n) => named.includes(n) && CHECK_FRAME.test(n.inner))) {
      for (const node of frame) node.check = true;
    }
  }
  return named.length > 0;
}

function squeeze(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
