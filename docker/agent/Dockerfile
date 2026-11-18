# Agent container: hermes serve, the pipeline MCP server and Node for the Resumes cv
# scripts. Built from the official Hermes Agent image, which already ships Node 26.
# The Resumes folders and documents/ are bind-mounted at run time (compose.yaml), never
# copied in; .dockerignore keeps everything but the pipeline's own files out of the build.
# The review UI's web app (web/, #24) is built in a stage of its own, so its build tools
# never reach the agent image; only the static files in web/dist do.
FROM node:26-bookworm-slim AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM nousresearch/hermes-agent:v0.23.1

# The cv build renders HTML to PDF with Playwright's Chromium and reads PDFs with
# poppler (pdfinfo, pdftotext). The browser revision must match the playwright package
# in Resumes/cv/node_modules; the launcher passes its version. It goes next to the
# image's own pinned Chromium; skipping Playwright's browser GC keeps that one (and
# ffmpeg) in place.
ARG CV_PLAYWRIGHT_VERSION=1.63.0
USER root
RUN apt-get -o Acquire::Retries=3 update \
 && apt-get install -y --no-install-recommends poppler-utils \
 && PLAYWRIGHT_SKIP_BROWSER_GC=1 npx -y "playwright@${CV_PLAYWRIGHT_VERSION}" install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm

WORKDIR /opt/autopilot
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && rm -rf /root/.npm
COPY src ./src
COPY registry ./registry
COPY data ./data
COPY runbooks ./runbooks
COPY hermes ./hermes
COPY --from=web /web/dist ./web/dist
# pipeline.yml (#18), documents.yml (#16) and answers.yml (#15) are copied when present;
# the [l] globs let the build pass without them.
COPY search.yml companies.yml pipeline.ym[l] documents.ym[l] answers.ym[l] ./

# Mount points and the volume roots. A new named volume takes the owner of its mount
# point, so the hermes user can write the run state and the vault.
RUN mkdir -p /resumes /skills/resumes /documents /data/state/collected /data/state/logs /data/state/summaries /data/state/proof /data/vault /staging \
 && chown -R hermes:hermes /data /staging

# The Hermes job profile (#27) is written at every start, before the gateway, by this
# cont-init hook (src/hermes/main.ts). Hooks run in name order, after the image's own
# 01-hermes-setup has seeded and chowned HERMES_HOME.
COPY docker/agent/hermes-profile.sh /etc/cont-init.d/03-job-autopilot-profile
RUN chmod 0755 /etc/cont-init.d/03-job-autopilot-profile

# Paths the pipeline server reads (src/pipeline/main.ts). The Hermes job profile starts
# the server as `node /opt/autopilot/src/pipeline/main.ts` and passes it this environment
# (every AUTOPILOT_* and MAILFLARE_* variable, as references).
ENV AUTOPILOT_APP=/opt/autopilot \
    AUTOPILOT_APPLY_SKILLS=/skills/resumes \
    AUTOPILOT_RESUMES=/resumes \
    AUTOPILOT_PROFILE=/resumes/profile/personal_profile.yml \
    AUTOPILOT_TRACKER=/resumes/applications/tracker.yml \
    AUTOPILOT_SEARCH=/opt/autopilot/search.yml \
    AUTOPILOT_COMPANIES=/opt/autopilot/companies.yml \
    AUTOPILOT_PIPELINE=/opt/autopilot/pipeline.yml \
    AUTOPILOT_ANSWERS=/opt/autopilot/answers.yml \
    AUTOPILOT_SUMMARY_DIR=/data/state/summaries \
    AUTOPILOT_REGISTRY_SEEDS=/opt/autopilot/registry/seeds \
    AUTOPILOT_STATE_DB=/data/state/state.db \
    AUTOPILOT_COLLECTED=/data/state/collected/collected.json.gz \
    AUTOPILOT_DOCUMENTS=/documents \
    AUTOPILOT_VAULT=/data/vault/vault.age \
    AUTOPILOT_DOCUMENTS_CONFIG=/opt/autopilot/documents.yml \
    AUTOPILOT_STAGING=/staging \
    AUTOPILOT_RUNBOOKS=/opt/autopilot/runbooks \
    AUTOPILOT_PROOF=/data/state/proof

# The image's /init (s6-overlay) stays the entrypoint; it drops to the hermes user.
WORKDIR /opt/data
