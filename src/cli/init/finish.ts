// Init step "finish": offers to put `otium` on the PATH, runs the doctor checks online and
// says whether the first night can run. Owns no checks itself (checks.ts does).

import { formatChecks, runChecks } from "../checks.ts";
import { type Wizard, install } from "./shared.ts";

/** Runs the online checks and prints the report; failures are listed, not thrown. */
export async function stepFinish(w: Wizard): Promise<void> {
  const { ctx, p } = w;
  if (!ctx.system.which("otium") && (await p.confirm({ message: "Add the otium command to your PATH (npm link)?" }))) {
    await install(w, "npm", ["link"]);
  }
  const report = await p.spin("Checking everything", () => runChecks(ctx, { online: true }), (c) => {
    const fails = c.filter((x) => x.status === "fail").length;
    return fails ? `${fails} still to fix.` : "Everything is ready.";
  });
  p.note(formatChecks(report, false), "otium doctor");
  const ready = !report.some((c) => c.status === "fail");
  if (ready && (await p.confirm({ message: "Start the services automatically when you open Hermes or the dashboard (launchd)?", initial: false }))) {
    await install(w, "bash", ["scripts/otium.sh", "on-demand", "install"]);
  }
  const cmd = ctx.system.which("otium") ? "otium" : "./otium";
  p.note(
    [
      `${cmd} login       sign in to LinkedIn and the job boards once (services stopped)`,
      `${cmd} start       start the services`,
      `${cmd} run dry     a whole night that stops before every Submit`,
      `${cmd} open        the dashboard: what needs you, drafts, results`,
      `${cmd} run live    when the dry run looks right`,
      `${cmd} doctor      check the setup again`,
    ].join("\n"),
    "Next",
  );
  p.outro(ready ? "Setup done." : `Setup saved. Fix what doctor lists, then run \`${cmd} doctor\`.`);
}
