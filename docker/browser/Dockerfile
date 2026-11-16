# Browser container: Google Chrome, headed on a virtual display (Xvfb), driven by the
# agent through Playwright MCP over HTTP, and shown to Harsh through noVNC. Its only
# storage is the browser-profile volume; it gets no files from the host.
FROM node:26-trixie-slim

ARG PLAYWRIGHT_MCP_VERSION=0.0.84

RUN apt-get -o Acquire::Retries=3 update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl gnupg locales tzdata \
      xvfb x11vnc fluxbox novnc websockify \
      fonts-liberation fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji \
 && sed -i -e 's/^# *\(de_DE.UTF-8\)/\1/' -e 's/^# *\(en_US.UTF-8\)/\1/' /etc/locale.gen && locale-gen \
 && install -d -m 0755 /etc/apt/keyrings \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" \
      > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update && apt-get install -y --no-install-recommends google-chrome-stable \
 && npm install -g "@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}" \
 && rm -rf /var/lib/apt/lists/* /root/.npm

RUN useradd --create-home --shell /usr/sbin/nologin browser \
 && install -d -o browser -g browser /home/browser/profile /home/browser/output /staging
COPY --chmod=0755 start.sh /usr/local/bin/start-browser
COPY open-window.mjs /usr/local/share/open-window.mjs

USER browser
WORKDIR /home/browser
ENV DISPLAY=:99 \
    TZ=Europe/Berlin \
    LANG=de_DE.UTF-8 \
    LANGUAGE=de_DE:de:en
EXPOSE 8931 6080
CMD ["start-browser"]
