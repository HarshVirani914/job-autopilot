// Writes the Hermes job profile into a Hermes home (issue #27). scripts/autopilot.sh runs
// it at every `up` (and `acceptance`), so the profile is always the one this repository
// describes; edits made from Hermes.app do not survive the next `up`.
//
//   node src/hermes/main.ts install [--home DIR] [--profile NAME]
//       (defaults: $HERMES_HOME, then ~/.hermes; profile job-autopilot)
//
// It writes {home}/profiles/{NAME}/config.yaml, SOUL.md and .env, and nothing else in the
// Hermes home: Harsh's own default profile is left alone. Settings, from the environment:
//   PLAYWRIGHT_MCP_URL          Playwright MCP as the pipeline's browser proxy serves it
//                               (required; refused unless it is AUTOPILOT_BROWSER_PROXY,
//                               and over HTTP unless it is on the pipeline's host)
//   AUTOPILOT_BROWSER_PROXY     where the browser proxy listens (default 127.0.0.1:8932)
//   AUTOPILOT_BROWSER_UPSTREAM  Playwright MCP itself, never used directly
//   AUTOPILOT_LISA_PROXY        the pipeline's LISA proxy (default 127.0.0.1:4100);
//   AUTOPILOT_MODEL_URL         or the model base URL in full
//   AUTOPILOT_LISA_MODELS / AUTOPILOT_LISA_VISION_MODELS (or AUTOPILOT_LISA_MODEL,
//   AUTOPILOT_LISA_VISION_MODEL): the profile names the first of each chain (default
//   lisa-pro, lisa-vision); the LISA proxy maps it to the chain's working model
//   AUTOPILOT_PIPELINE_MCP_URL  the pipeline server over HTTP with the bearer token in
//                               AUTOPILOT_PIPELINE_TOKEN, which must be set (the
//                               launcher's way); unset: a stdio subprocess (development)
//   AUTOPILOT_APP               where this repository is installed (default: this checkout);
//                               the pipeline server and the orchestration skill are there
//   AUTOPILOT_RUN_SKILLS        the orchestration skill's folder (default: hermes/skills here;
//                               the launcher passes a read-only copy, runs/hermes-skills/run)
//   AUTOPILOT_APPLY_SKILLS      a folder holding only the Resumes apply skill (the launcher
//                               passes a read-only copy, runs/hermes-skills/resumes)
// The config names the pipeline server's secrets as ${NAME} references. Hermes 0.23.1
// resolves those from the profile's own .env, not the process environment, so the installer
// also writes {home}/profiles/{NAME}/.env (0600) with each referenced variable taken from
// this environment. Values are never printed.

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { stringify } from "yaml";

import { chainsFromEnv } from "../lisa/models.ts";
import { checkJobProfile, jobProfile, PROFILE_NAME, referencedVariables, type PipelineServer } from "./profile.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../..");

/** Variables the pipeline server reads, besides every AUTOPILOT_* and MAILFLARE_* one. */
const PIPELINE_PASSTHROUGH = [
  "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NO_PROXY", "no_proxy", "NODE_USE_ENV_PROXY",
  "PLAYWRIGHT_BROWSERS_PATH", "TZ",
  // For `hermes send`, the out-of-window needs-you message (AUTOPILOT_CHAT_TARGET, #24).
  "HERMES_HOME",
];

const HEADER = "# Written by job-autopilot (src/hermes/main.ts) at every scripts/autopilot.sh up;\n# edit the generator, not this file.\n";

class InstallError extends Error {}

function install(home: string, profile: string, env: NodeJS.ProcessEnv): string[] {
  const browserProxy = env["AUTOPILOT_BROWSER_PROXY"] || "127.0.0.1:8932";
  const playwrightUrl = env["PLAYWRIGHT_MCP_URL"];
  if (!playwrightUrl) throw new InstallError("PLAYWRIGHT_MCP_URL is not set: Hermes must reach Playwright MCP through the pipeline's browser proxy");

  const app = env["AUTOPILOT_APP"] || repo;
  const pipelineUrl = env["AUTOPILOT_PIPELINE_MCP_URL"];
  if (pipelineUrl && !env["AUTOPILOT_PIPELINE_TOKEN"]) {
    throw new InstallError("AUTOPILOT_PIPELINE_MCP_URL is set but AUTOPILOT_PIPELINE_TOKEN is not: the pipeline refuses every call without it");
  }
  const pipeline: PipelineServer = pipelineUrl
    ? { transport: "http", url: pipelineUrl, tokenEnv: "AUTOPILOT_PIPELINE_TOKEN" }
    : {
        transport: "stdio",
        command: "node",
        args: [join(app, "src/pipeline/main.ts")],
        env: [
          ...Object.keys(env).filter((n) => n.startsWith("AUTOPILOT_") || n.startsWith("MAILFLARE_")).sort(),
          ...PIPELINE_PASSTHROUGH.filter((n) => n in env),
        ],
      };

  // Read-only copies the launcher makes: Hermes edits skills in external_dirs in place where it can.
  const skillDirs = [env["AUTOPILOT_RUN_SKILLS"] || join(app, "hermes/skills"), env["AUTOPILOT_APPLY_SKILLS"] || join(app, "runs/hermes-skills/resumes")];

  const chains = chainsFromEnv(env);
  const config = jobProfile({
    pipeline,
    playwrightUrl,
    modelUrl: env["AUTOPILOT_MODEL_URL"] || `http://${env["AUTOPILOT_LISA_PROXY"] || "127.0.0.1:4100"}/v1`,
    // The first name of each chain: the proxy sends a call to its chain's working model.
    model: chains.models[0] as string,
    visionModel: chains.visionModels[0] as string,
    skillDirs,
  });
  const problems = checkJobProfile(config, { browserProxy, browserUpstream: env["AUTOPILOT_BROWSER_UPSTREAM"] });
  if (problems.length > 0) throw new InstallError(`refusing to write the job profile:\n  ${problems.join("\n  ")}`);

  const profileDir = join(home, "profiles", profile);
  // Hermes resolves ${NAME} in mcp_servers from the profile's .env, not the process environment.
  const dotenv = referencedVariables(config).map((name) => {
    const value = env[name];
    if (value === undefined || value === "") throw new InstallError(`the profile references \${${name}}, which is not set in the environment`);
    if (/[\r\n\0]/.test(value)) throw new InstallError(`${name} contains a line break and cannot be written to the profile's .env`);
    return `${name}=${/^[A-Za-z0-9_.\-+\/=:@]+$/.test(value) ? value : JSON.stringify(value)}\n`;
  });
  const written = [
    writeAtomic(join(profileDir, ".env"), dotenv.join(""), 0o600),
    writeAtomic(join(profileDir, "config.yaml"), HEADER + stringify(config, { aliasDuplicateObjects: false })),
    writeAtomic(join(profileDir, "SOUL.md"), readFileSync(join(repo, "hermes/SOUL.md"), "utf8")),
  ];
  return written;
}

function writeAtomic(path: string, content: string, mode = 0o644): string {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
  return path;
}

const [command, ...rest] = process.argv.slice(2);
if (command !== "install") {
  console.error("usage: node src/hermes/main.ts install [--home DIR] [--profile NAME]");
  process.exit(2);
}
const homeAt = rest.indexOf("--home");
const home = (homeAt >= 0 ? rest[homeAt + 1] : process.env["HERMES_HOME"]) || join(homedir(), ".hermes");
const profileAt = rest.indexOf("--profile");
const profile = profileAt >= 0 ? rest[profileAt + 1] : PROFILE_NAME;
if (!profile || !/^[a-z0-9][a-z0-9-]*$/.test(profile)) {
  console.error("hermes profile: --profile wants a lowercase name (letters, digits, -)");
  process.exit(2);
}
try {
  for (const path of install(home, profile, process.env)) console.log(`wrote ${path}`);
} catch (err) {
  if (err instanceof InstallError) {
    console.error(`hermes profile: ${err.message}`);
    process.exit(1);
  }
  throw err;
}
