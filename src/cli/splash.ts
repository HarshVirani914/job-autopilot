// The screen `otium` prints with no command: the brand mark (the setting sun) in text next to
// the name, the version and the few commands a new user needs. Plain text when the output is
// not a terminal or is narrow, so nothing breaks in pipes or small windows.

/** The mark from web/public/favicon.svg as text: a silhouette shaded from dense at the top to light at the bottom. */
const MARK = [
  "            :=+*#%@@@@%#*+=:",
  "         -*%@@@@@@@@@@@@@@@@%*-",
  "       +%%%%%%%%%%%%%%%%%%%%%%%%+",
  "     +%%%%%%%%%%%%%%%%%%%%%%%%%%%%+",
  "   :#%%%%%%%%%%%%%%%%%%%%%%%%%%%%%%#:",
  "  -##################################-",
  " :####################################:",
  " *####################################*",
  "-**************************************-",
  "+**************************************+",
  "+**************************************+",
  "",
  ":--------------------------------------:",
  ":++++++++++++++++++++++++++++++++++++++:",
  " =++++++++++++++++++++++++++++++++++++=",
  " .====================================.",
  "  :==================================:",
];

const ORANGE = "\x1b[38;2;255;77;31m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

const START: [command: string, what: string][] = [
  ["otium init", "guided setup"],
  ["otium login", "sign in to the job boards once"],
  ["otium run dry", "a whole night that stops before every Submit"],
  ["otium open", "the dashboard"],
];

export interface SplashOptions {
  version: string;
  /** The services now running, shown as one status line; omitted when unknown. */
  stack?: { running: string[]; awake: boolean };
  /** Terminal width; unknown (not a terminal) draws no mark. */
  columns: number | undefined;
  color: boolean;
}

/** The mark is drawn only when it fits beside the text. */
const MARK_WIDTH = 40;
const MIN_COLUMNS = MARK_WIDTH + 2 + 52;

/** One line: whether the services run, and the command that fits that state. */
function stackLine(stack: NonNullable<SplashOptions["stack"]>, paint: (s: string, ...codes: string[]) => string): string {
  if (stack.running.length === 0) return `${paint("○", DIM)} stopped       ${paint("otium start", ORANGE)}`;
  const awake = stack.awake ? ", Mac kept awake" : "";
  return `${paint("●", ORANGE)} running: ${stack.running.join(", ")}${awake}   ${paint("otium stop", ORANGE)}`;
}

/** The splash screen text, ending in a newline. */
export function splash(o: SplashOptions): string {
  const paint = (s: string, ...codes: string[]) => (o.color ? `${codes.join("")}${s}${RESET}` : s);
  const rule = "─".repeat(46);
  const right: string[] = [
    paint("Otium", BOLD, ORANGE),
    "Finds jobs, tailors your CV, applies overnight.",
    "",
    paint(`v${o.version}`, DIM),
    paint(rule, DIM),
    "",
    ...(o.stack ? [stackLine(o.stack, paint), ""] : []),
    "Get started",
    "",
    ...START.map(([cmd, what], i) => `${i === 0 ? paint(">", ORANGE) : " "} ${paint(cmd.padEnd(16), ORANGE)}${paint(what, DIM)}`),
    "",
    `  ${paint("otium help".padEnd(16), ORANGE)}${paint("view all commands", DIM)}`,
  ];
  if (o.columns === undefined || o.columns < MIN_COLUMNS) return `${right.join("\n")}\n`;
  const rows = Math.max(MARK.length, right.length);
  const top = Math.floor((rows - right.length) / 2);
  const lines: string[] = [];
  for (let i = 0; i < rows; i++) {
    const art = MARK[i] ?? "";
    // The lower, lighter half of the mark is dimmed to read as a fade.
    const drawn = o.color && art ? paint(art, ...(i > MARK.length * 0.6 ? [DIM, ORANGE] : [ORANGE])) : art;
    lines.push(`${drawn}${" ".repeat(MARK_WIDTH + 2 - art.length)}${right[i - top] ?? ""}`.trimEnd());
  }
  return `${lines.join("\n")}\n`;
}
