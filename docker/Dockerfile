FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
RUN apt-get update && apt-get install -y --no-install-recommends git python3 python3-venv python3-pytest ripgrep ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/mapachik
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY docker/worker.mjs ./
ENV HOME=/worker PI_CODING_AGENT_DIR=/tmp/pi PI_SKIP_VERSION_CHECK=1
WORKDIR /project
ENTRYPOINT ["node","/opt/mapachik/worker.mjs"]
