# Habitat's HTTP API and MCP endpoint over the demo snapshot, which is built from the committed
# fixtures while the image is built. The running container needs no network. `docker compose up`
# builds and starts it (compose.yaml).
#
# The base is the official Node 24 slim image, pinned to the 24.22.3 patch release by tag only. To
# pin it to a digest as well, append the digest that
# `docker buildx imagetools inspect node:24.22.3-slim` prints, as node:24.22.3-slim@sha256:<digest>.
ARG NODE_IMAGE=node:24.22.3-slim

# Production dependencies only. The embedding runtime that dense search can load
# (@huggingface/transformers) is not a dependency, so it is not installed and search in the image
# is lexical. No production package has an install script.
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && npm cache clean --force

# The demo snapshot: the SEC and eCFR fixtures are ingested offline into a working store, and the
# latest commit is exported to <data>/snapshots/<id>.habitat. The step runs with no network
# (RUN --network=none needs BuildKit, the default builder since Docker 23 and the one docker
# compose uses), so the snapshot cannot depend on a download. The file is then verified (every
# record id, the digest, the manifest, and the id against the file name) and copied out alone,
# without the working store.
FROM deps AS demo
COPY src ./src
COPY test/fixtures ./test/fixtures
RUN --network=none node src/cli/main.ts demo --data /tmp/demo
RUN set -eu; \
    mkdir /snapshot; \
    cp /tmp/demo/snapshots/*.habitat /snapshot/; \
    count=$(find /snapshot -name '*.habitat' | wc -l); \
    if [ "$count" -ne 1 ]; then echo "expected one snapshot file, found $count" >&2; exit 1; fi; \
    node src/cli/main.ts snapshot verify /snapshot/*.habitat

# The runtime: Node runs the TypeScript sources directly (there is no build step), as the
# unprivileged `node` user of the base image. Code and snapshot stay owned by root, so the server
# cannot change them, and the snapshot opens read-only with no sidecar files, so the container
# also runs on a read-only root filesystem.
FROM ${NODE_IMAGE} AS runtime
ENV HABITAT_HOST=0.0.0.0 \
    HABITAT_PORT=8787
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY --from=demo /snapshot/ ./snapshot/
USER node
EXPOSE 8787
# Slim images have no curl, so Node's fetch checks /healthz. Its Host header names loopback at the
# bound port, which the server's host check always accepts.
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.HABITAT_PORT || '8787') + '/healthz', { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# The snapshot's file name is its id, which depends on the fixtures and the code, so the shell
# expands it; the build checked that exactly one file is there. `exec` makes Node PID 1, and
# serve stops cleanly on the SIGTERM that `docker stop` sends.
CMD ["sh", "-c", "exec node src/cli/main.ts serve --snapshot /app/snapshot/*.habitat"]
