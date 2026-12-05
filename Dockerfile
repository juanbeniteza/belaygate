# belaygate gateway image.
#   docker build -t belaygate .
#   docker run --rm -p 8787:8787 belaygate dev --host 0.0.0.0      # fake cluster, for trying it
#   docker run -d -p 8787:8787 \
#     -v /etc/belaygate:/etc/belaygate:ro -v belaygate-state:/var/lib/belaygate belaygate
# See docs/install.md.

FROM node:24.23.0-alpine3.25 AS build
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/adapter-proxmox/package.json packages/adapter-proxmox/
COPY packages/fake-pve/package.json packages/fake-pve/
COPY packages/server/package.json packages/server/
RUN pnpm install --frozen-lockfile
COPY tsconfig.base.json tsconfig.json ./
COPY packages ./packages
# The server build copies these into share/ (example config, policy and systemd unit).
COPY examples ./examples
COPY deploy ./deploy
RUN pnpm build \
 && pnpm --filter belaygate deploy --legacy --prod /out

FROM node:24.23.0-alpine3.25
ENV NODE_ENV=production \
    BELAYGATE_CONFIG=/etc/belaygate/belaygate.yaml \
    BELAYGATE_CONTAINER=docker
# The state directory must be private to the gateway user (belaygate refuses 0755).
RUN mkdir -p /var/lib/belaygate /etc/belaygate \
 && chown node:node /var/lib/belaygate \
 && chmod 700 /var/lib/belaygate
COPY --from=build /out /app
# `docker exec belaygate belaygate pending` and the other CLI commands.
RUN printf '#!/bin/sh\nexec node /app/dist/cli.js "$@"\n' > /usr/local/bin/belaygate \
 && chmod 755 /usr/local/bin/belaygate
USER node
WORKDIR /var/lib/belaygate
VOLUME ["/var/lib/belaygate"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8787/healthz >/dev/null || exit 1
ENTRYPOINT ["node", "/app/dist/cli.js"]
CMD ["serve"]
