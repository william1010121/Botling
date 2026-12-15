# The Remote v1 relay (docs/remote-v1.md, "Deploy the relay"). It copies in build output only, so build first:
#   cd desktop && npm run build          # writes out/relay/main.cjs and out/web-remote/
#   docker build -f ../relay/Dockerfile -t botling-relay out    # from desktop/, with desktop/out as the context
# The relay is one bundled file using only Node built-ins (its WebSocket server is relay/src/ws-server.ts), so there is
# no npm install. Settings come from RELAY_* variables (relay/src/config.ts): RELAY_ROOMS (comma-separated room ids,
# required for anything to work), RELAY_TRUST_PROXY (the TLS proxy's IP), optionally RELAY_ORIGINS.
FROM node:24-slim
WORKDIR /relay
COPY relay/ out/relay/
COPY web-remote/ out/web-remote/
ENV RELAY_HOST=0.0.0.0 RELAY_PORT=8787 RELAY_STATIC=out/web-remote
USER node
EXPOSE 8787
# Exec form: node is PID 1 and gets SIGTERM itself (relay/src/main.ts closes and exits). Rooms come from RELAY_ROOMS.
CMD ["node", "out/relay/main.cjs"]
