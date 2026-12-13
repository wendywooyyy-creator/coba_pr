# PR Bot di VPS — Chromium + Xvfb di dalam container
# Versi image harus sama dengan playwright di package.json (1.66.0)
FROM mcr.microsoft.com/playwright:v1.66.0-jammy

WORKDIR /app

COPY vps/package.json vps/package-lock.json ./vps/
RUN cd vps && (npm ci --no-audit --no-fund || npm install --no-audit --no-fund)

COPY . /app

ENV PROFILE_DIR=/data/profile
ENV HEARTBEAT_SEC=60

EXPOSE 8787

# Chromium butuh display → Xvfb. Bot tidak berjalan tanpa layar virtual.
CMD ["xvfb-run", "-a", "--server-args=-screen 0 1280x900x24", "node", "vps/run.mjs"]
