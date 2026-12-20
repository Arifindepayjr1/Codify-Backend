# Standalone code runner, for hosts that do not expose a Docker daemon.
FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends gcc libc6-dev libseccomp-dev procps python3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY server.js sandbox.c ./
RUN gcc -O2 -Wall -Werror sandbox.c -o sandbox -lseccomp \
    && mkdir -m 711 /jobs \
    # Submitted programs may only write inside their own job directory.
    && chmod 755 /tmp /var/tmp

# Starts as root only to switch each job to its own unprivileged uid.
CMD ["node", "server.js"]
