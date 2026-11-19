# Pipeline container (issue #52): the pipeline MCP server over Streamable HTTP, its LISA
# proxy and redacting browser proxy, and Node with the Resumes cv toolchain. The review UI
# (#24) runs from the same image in a container of its own. Every secret of the stack but
# the gateway sign-in and the VNC password lives here, never in the agent container.
# The Resumes folders and documents/ are bind-mounted at run time (compose.yaml), never
# copied in; .dockerignore keeps everything but the pipeline's own files out of the build.
# The review UI's web app (web/) is built in a stage of its own, so its build tools never
# reach the image; only the static files in web/dist do.
FROM node:26-trixie-slim AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM node:26-trixie-slim

# The cv build renders HTML to PDF with Playwright's Chromium and reads PDFs with
# poppler (pdfinfo, pdftotext); curl is for `scripts/autopilot.sh check`. The browser revision must match the playwright package
# in Resumes/cv/node_modules; the launcher passes its version. PLAYWRIGHT_BROWSERS_PATH
# puts it where the unprivileged user finds it.
ARG CV_PLAYWRIGHT_VERSION=1.63.0
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN apt-get -o Acquire::Retries=3 update \
 && apt-get install -y --no-install-recommends poppler-utils ca-certificates curl \
 && npx -y "playwright@${CV_PLAYWRIGHT_VERSION}" install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm

# uid/gid 10000: the owner the state, vault and staging volumes have had since the agent
# image (the Hermes image's `hermes` user) wrote them, so existing volumes stay writable.
RUN groupadd --gid 10000 autopilot && useradd --uid 10000 --gid 10000 --no-create-home --home-dir /data autopilot

WORKDIR /opt/autopilot
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && rm -rf /root/.npm
COPY src ./src
COPY registry ./registry
COPY data ./data
COPY runbooks ./runbooks
COPY --from=web /web/dist ./web/dist
# pipeline.yml (#18), documents.yml (#16) and answers.yml (#15) are copied when present;
# the [l] globs let the build pass without them.
COPY search.yml companies.yml pipeline.ym[l] documents.ym[l] answers.ym[l] ./

# Mount points and the volume roots. A new named volume takes the owner of its mount
# point, so the pipeline user can write the run state and the vault.
RUN mkdir -p /resumes /documents /data/state/collected /data/state/logs /data/state/summaries /data/state/proof /data/vault /staging \
 && chown -R autopilot:autopilot /data /staging

# Paths the pipeline server reads (src/pipeline/main.ts).
ENV AUTOPILOT_APP=/opt/autopilot \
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
    AUTOPILOT_PROOF=/data/state/proof \
    AUTOPILOT_LOGS=/data/state/logs

USER autopilot
WORKDIR /data/state
ENTRYPOINT ["node", "/opt/autopilot/src/pipeline/main.ts"]
