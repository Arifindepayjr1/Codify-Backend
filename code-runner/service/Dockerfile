# Standalone code runner, for hosts that do not expose a Docker daemon.
FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends gcc libc6-dev libseccomp-dev python3 tini \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY server.js sandbox.c ./
RUN gcc -O2 -Wall -Werror sandbox.c -o sandbox -lseccomp \
    && mkdir -m 711 /jobs

# Starts as root only to switch each job to its own unprivileged uid.
# tini reaps orphaned processes, which would otherwise use up a job's limit.
CMD ["tini", "-s", "--", "node", "server.js"]
