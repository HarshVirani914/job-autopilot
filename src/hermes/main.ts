// Writes the Hermes job profile into a Hermes home (issue #27). The agent container runs
// it at every start (docker/agent/hermes-profile.sh), before `hermes -p job-autopilot
// serve`, so the profile is always the one this repository describes; edits made from
// Hermes.app do not survive a restart.
//
//   node src/hermes/main.ts install [--home DIR]     (default: $HERMES_HOME)
//
// It writes {home}/profiles/job-autopilot/config.yaml and SOUL.md, and an inert
// {home}/config.yaml for the default profile. Settings, from the container environment:
//   PLAYWRIGHT_MCP_URL          Playwright MCP as the pipeline's browser proxy serves it
//                               (required; refused unless it is AUTOPILOT_BROWSER_PROXY,
//                               and over HTTP unless it is on the pipeline's host)
//   AUTOPILOT_BROWSER_PROXY     where the browser proxy listens (default 127.0.0.1:8932)
//   AUTOPILOT_BROWSER_UPSTREAM  the browser container's Playwright MCP, never used directly
//   AUTOPILOT_LISA_PROXY        the pipeline's LISA proxy (default 127.0.0.1:4100);
//   AUTOPILOT_MODEL_URL         or the model base URL in full (#52: http://pipeline:4100/v1)
//   AUTOPILOT_LISA_MODELS / AUTOPILOT_LISA_VISION_MODELS (or AUTOPILOT_LISA_MODEL,
//   AUTOPILOT_LISA_VISION_MODEL): the profile names the first of each chain (default
//   lisa-pro, lisa-vision); the LISA proxy maps it to the chain's working model
//   AUTOPILOT_PIPELINE_MCP_URL  the pipeline server over HTTP with the bearer token in
//                               AUTOPILOT_PIPELINE_TOKEN, which must be set (#52; the
//                               agent container); unset: a stdio subprocess (development)
//   AUTOPILOT_APP               where this repository is installed (default: this checkout);
//                               the pipeline server and the orchestration skill are there
//   AUTOPILOT_APPLY_SKILLS      the folder the Resumes apply skill is mounted in, read-only
//                               (default /skills/resumes)
// The config names the pipeline server's secrets as ${NAME} references. Hermes 0.23.1
// resolves those from the profile's own .env, not the process environment, so the installer
// also writes {home}/profiles/job-autopilot/.env (0600, owned by whoever runs it: the hermes
// user) with each referenced variable taken from this environment. Values are never printed.

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { stringify } from "yaml";

import { chainsFromEnv } from "../lisa/models.ts";
import { checkJobProfile, inertProfile, jobProfile, PROFILE_NAME, referencedVariables, type PipelineServer } from "./profile.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../..");

/** Variables the pipeline server reads, besides every AUTOPILOT_* and MAILFLARE_* one. */
const PIPELINE_PASSTHROUGH = [
  "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NO_PROXY", "no_proxy", "NODE_USE_ENV_PROXY",
  "PLAYWRIGHT_BROWSERS_PATH", "TZ",
  // For `hermes send`, the out-of-window needs-you message (AUTOPILOT_CHAT_TARGET, #24).
  "HERMES_HOME",
];

const HEADER = "# Written by job-autopilot (src/hermes/main.ts) at every start of the agent container;\n# edit the generator, not this file.\n";

class InstallError extends Error {}

function install(home: string, env: NodeJS.ProcessEnv): string[] {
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

  // Linked, never copied: the apply skill stays in Harsh's Resumes repository.
  const skillDirs = [join(app, "hermes/skills"), env["AUTOPILOT_APPLY_SKILLS"] || "/skills/resumes"];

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

  const profileDir = join(home, "profiles", PROFILE_NAME);
  // Hermes resolves ${NAME} in mcp_servers from the profile's .env, not the process environment.
  const dotenv = referencedVariables(config).map((name) => {
    const value = env[name];
    if (value === undefined || value === "") throw new InstallError(`the profile references \${${name}}, which is not set in the container environment`);
    if (/[\r\n\0]/.test(value)) throw new InstallError(`${name} contains a line break and cannot be written to the profile's .env`);
    return `${name}=${/^[A-Za-z0-9_.\-+\/=:@]+$/.test(value) ? value : JSON.stringify(value)}\n`;
  });
  const written = [
    writeAtomic(join(profileDir, ".env"), dotenv.join(""), 0o600),
    writeAtomic(join(profileDir, "config.yaml"), HEADER + stringify(config, { aliasDuplicateObjects: false })),
    writeAtomic(join(profileDir, "SOUL.md"), readFileSync(join(repo, "hermes/SOUL.md"), "utf8")),
    writeAtomic(join(home, "config.yaml"), HEADER + "# The default profile does nothing; use the job-autopilot profile.\n" + stringify(inertProfile(), { aliasDuplicateObjects: false })),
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
  console.error("usage: node src/hermes/main.ts install [--home DIR]");
  process.exit(2);
}
const homeAt = rest.indexOf("--home");
const home = homeAt >= 0 ? rest[homeAt + 1] : process.env["HERMES_HOME"];
if (!home) {
  console.error("hermes profile: no Hermes home (--home or HERMES_HOME)");
  process.exit(2);
}
try {
  for (const path of install(home, process.env)) console.log(`wrote ${path}`);
} catch (err) {
  if (err instanceof InstallError) {
    console.error(`hermes profile: ${err.message}`);
    process.exit(1);
  }
  throw err;
}
