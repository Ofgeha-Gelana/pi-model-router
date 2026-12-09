FROM node:22-bookworm-slim

# Tools Pi's agent will commonly need
RUN apt-get update && apt-get install -y --no-install-recommends \
    git ca-certificates curl python3 build-essential \
    && rm -rf /var/lib/apt/lists/*

# Pinned platform: Pi 1.8.0 (the package is now @earendil-works/pi-coding-agent)
RUN npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.8.0

# Run as a non-root user
RUN useradd -m -s /bin/bash pi
USER pi
WORKDIR /workspace

# The router, installed as a global Pi extension (auto-discovered).
# Runtime dependency: yaml@2.9.0 only, the same version Pi 1.8.0 ships.
COPY --chown=pi:pi plugin/package.json /home/pi/.pi/agent/extensions/copperline-router/package.json
COPY --chown=pi:pi plugin/src /home/pi/.pi/agent/extensions/copperline-router/src
COPY --chown=pi:pi policy/router-policy.yaml policy/reference-prices.json /home/pi/.pi/agent/extensions/copperline-router/
COPY --chown=pi:pi eval/platform /home/pi/probe
RUN cd /home/pi/.pi/agent/extensions/copperline-router && npm install --omit=dev --ignore-scripts --no-audit --no-fund

# Usage (keys only via env, never baked in):
#   docker build -t copperline-pi .
#   docker run --rm -it -e OPENROUTER_API_KEY -v "$PWD/scratch:/workspace" copperline-pi \
#     pi --provider openrouter --model copperline/auto   # free models only, see policy
