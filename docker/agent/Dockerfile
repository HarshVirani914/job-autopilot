# Agent container: `hermes serve`, the gateway Hermes.app connects to, and nothing else.
# Built from the official Hermes Agent image, which ships Node 26 for the profile
# installer. Since #52 the pipeline MCP server, the cv toolchain, the Resumes folders and
# every LISA, Mailflare and vault secret are in the pipeline container
# (docker/pipeline/Dockerfile); Hermes reaches the pipeline over HTTP with a bearer token.
FROM nousresearch/hermes-agent:v0.23.1

USER root
WORKDIR /opt/autopilot
# The profile installer (src/hermes/) needs the yaml package; the orchestration skill and
# SOUL.md are in hermes/. Nothing else of the repository enters this image.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && rm -rf /root/.npm
COPY src/hermes ./src/hermes
# The profile installer reads the LISA model chain (src/hermes/ imports src/lisa/models.ts).
COPY src/lisa/models.ts ./src/lisa/models.ts
COPY hermes ./hermes

# The Resumes apply skill is bind-mounted here read-only (compose.yaml).
RUN mkdir -p /skills/resumes

# The Hermes job profile (#27) is written at every start, before the gateway, by this
# cont-init hook (src/hermes/main.ts). Hooks run in name order, after the image's own
# 01-hermes-setup has seeded and chowned HERMES_HOME.
COPY docker/agent/hermes-profile.sh /etc/cont-init.d/03-job-autopilot-profile
RUN chmod 0755 /etc/cont-init.d/03-job-autopilot-profile

# Where the installer finds the orchestration skill and the apply skill.
ENV AUTOPILOT_APP=/opt/autopilot \
    AUTOPILOT_APPLY_SKILLS=/skills/resumes

# The image's /init (s6-overlay) stays the entrypoint; it drops to the hermes user.
WORKDIR /opt/data
