// Writes the Hermes job profile into a Hermes home: config.yaml, SOUL.md and .env of one profile,
// and nothing else, so the user's own default profile is left alone. scripts/otium.sh runs it at
// every `up`, so the profile always matches this repository. Settings: see docs/reference.md.
//
//   node src/hermes/main.ts install [--home DIR] [--profile NAME]

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { stringify } from "yaml";

import { writeFileAtomic } from "../files/atomic.ts";
import { modelEnv } from "../config/model-env.ts";
import { chainsFromEnv } from "../model-proxy/models.ts";
import { checkJobProfile, jobProfile, PROFILE_NAME, referencedVariables, type PipelineServer } from "./profile.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../..");

/** Variables the pipeline server reads, besides every AUTOPILOT_* and MAILFLARE_* one. */
const PIPELINE_PASSTHROUGH = [
  "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NO_PROXY", "no_proxy", "NODE_USE_ENV_PROXY",
  "PLAYWRIGHT_BROWSERS_PATH", "TZ",
  // For `hermes send`, the out-of-window needs-you message (AUTOPILOT_CHAT_TARGET).
  "HERMES_HOME",
];

const HEADER = "# Written by otium (src/hermes/main.ts) at every scripts/otium.sh up;\n# edit the generator, not this file.\n";

class InstallError extends Error {}

/** Writes the three profile files and returns their paths; throws InstallError with the reason when settings are missing or unsafe. */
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
  const skillDirs = [env["AUTOPILOT_RUN_SKILLS"] || join(app, "hermes/skills")];

  const chains = chainsFromEnv(env);
  if (chains.models.length === 0) throw new InstallError("no model is set: AUTOPILOT_MODEL_MODELS names the model Hermes calls (run `otium init model`)");
  const config = jobProfile({
    pipeline,
    playwrightUrl,
    modelUrl: env["AUTOPILOT_MODEL_URL"] || `http://${modelEnv(env, "PROXY") || "127.0.0.1:4100"}/v1`,
    // The first name of each chain: the proxy sends a call to its chain's working model.
    model: chains.models[0] as string,
    visionModel: chains.visionModels[0] ?? chains.models[0] as string,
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
  writeFileAtomic(path, content, { mode });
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
