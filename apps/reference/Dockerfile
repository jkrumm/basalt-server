# syntax=docker/dockerfile:1
# The reference app's image. The build context is the repository root (`make image`). Nothing pushes it.
# The Bun of package.json's packageManager.
FROM oven/bun:1.4.5-alpine AS build
WORKDIR /app

# The frozen install checks the whole workspace against bun.lock, so every member's manifest is present.
COPY package.json bun.lock bunfig.toml ./
COPY packages/basalt-config/package.json packages/basalt-config/package.json
COPY packages/server/package.json packages/server/package.json
COPY apps/reference/package.json apps/reference/package.json
RUN bun install --frozen-lockfile --production --ignore-scripts --filter basalt-reference

COPY packages/server/src packages/server/src
COPY apps/reference/src apps/reference/src
COPY apps/reference/drizzle apps/reference/drizzle
# A checkout's umask (files 0600) would otherwise reach the image and shut out the user it runs as.
RUN chmod -R u=rwX,go=rX apps packages package.json

FROM oven/bun:1.4.5-alpine
# NODE_ENV is Elysia's own switch for hiding validation internals; the app reads APP_ENV.
ENV NODE_ENV=production APP_ENV=prod HOST=0.0.0.0 PORT=3000
WORKDIR /app
COPY --from=build /app /app
ARG GIT_SHA=unknown
ENV GIT_SHA=${GIT_SHA}
USER bun
EXPOSE 3000
STOPSIGNAL SIGTERM
# Exec form: Bun is PID 1, gets the SIGTERM and drains.
CMD ["bun", "apps/reference/src/index.ts"]
