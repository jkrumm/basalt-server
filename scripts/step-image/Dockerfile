# syntax=docker/dockerfile:1
# The test step's image on the factory's step host (project.yaml `steps.test.dockerfile`): Ubuntu 24.04 as CI's
# `ubuntu-latest`, with what the suite runs that the factory's own image lacks: Node, because oxlint, tsc and
# drizzle-kit are Node packages whose bin shims start with `#!/usr/bin/env node` and the tests spawn them by path.
# Plus what the factory's image carries and a repo's own image must: git, jq, make, the pinned bun and the
# PostgreSQL 16 server binaries (`initdb` and `pg_ctl` on PATH, PG_BIN_DIR set): the test kit starts a private cluster in
# the step's container, as it does on the mini. The step host builds this once per content, from stdin: there is no
# build context, so nothing here is COPYed.
FROM ubuntu:24.04
# The factory passes BUN: the version of package.json's `packageManager`.
ARG BUN
# Keep equal to the node-version of .github/workflows/publish.yml.
ARG NODE=24.22.3

# The package's default cluster would be created at build time: no step reads it.
RUN mkdir -p /etc/postgresql-common && echo "create_main_cluster = false" > /etc/postgresql-common/createcluster.conf
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git jq make postgresql-16 unzip xz-utils \
 && rm -rf /var/lib/apt/lists/*
# A step runs as the step host's uid (501 on the MacBook), which this image does not know, and initdb refuses a uid with
# no passwd entry: the `test` target adds one, so /etc/passwd is writable for that user.
RUN chmod 666 /etc/passwd
ENV PG_BIN_DIR=/usr/lib/postgresql/16/bin
ENV PATH=/usr/lib/postgresql/16/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# The MacBook step host is ARM and runs the image natively: under x86 emulation oxlint cannot start tsgolint ("Cannot
# allocate memory") and the lint tests fail there. Bun names that architecture aarch64, Node arm64.
RUN arch=$(dpkg --print-architecture) && case "$arch" in amd64) bun=x64 ;; arm64) bun=aarch64 ;; *) exit 1 ;; esac \
 && curl -fsSL -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v$BUN/bun-linux-$bun.zip" \
 && unzip -q /tmp/bun.zip -d /tmp && mv "/tmp/bun-linux-$bun/bun" /usr/local/bin/bun && ln -s bun /usr/local/bin/bunx \
 && rm -rf /tmp/bun.zip "/tmp/bun-linux-$bun"

RUN arch=$(dpkg --print-architecture) && case "$arch" in amd64) node=x64 ;; arm64) node=arm64 ;; *) exit 1 ;; esac \
 && curl -fsSL "https://nodejs.org/dist/v$NODE/node-v$NODE-linux-$node.tar.xz" | tar -xJ -C /usr/local --strip-components=1 \
 && rm -f /usr/local/CHANGELOG.md /usr/local/LICENSE /usr/local/README.md
