# AB LIVE DHCP sync — build from the repo root:  docker build -f sync/Dockerfile -t ablive-dhcp-sync .
FROM node:22-alpine
WORKDIR /app
COPY sync/sync.js sync/plan.js ./
COPY public/dhcp-core.js ./
RUN mkdir -p /data && chown node:node /data
USER node
ENV STATE_DIR=/data NODE_ENV=production
VOLUME ["/data"]
HEALTHCHECK --interval=2m --timeout=10s CMD node -e "process.exit(0)"
CMD ["node", "sync.js"]
