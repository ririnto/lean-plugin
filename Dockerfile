FROM node:24.24.0-bookworm-slim AS build
COPY --from=oven/bun:1.5.0 /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile --ignore-scripts \
    && bun scripts/pack-main.ts /tmp/lean-plugin-mcp.tgz \
    && npm install --prefix /server --ignore-scripts --no-audit --no-fund /tmp/lean-plugin-mcp.tgz

FROM node:24.24.0-bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends bubblewrap ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /server/node_modules /server/node_modules
USER node
WORKDIR /project
CMD ["/server/node_modules/.bin/lean-mcp"]
