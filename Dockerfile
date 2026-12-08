# One image for the three processes (bot, web, migrate); the command picks the process.
# Secrets never enter the image: no ARG or ENV for them. They are files mounted at run time.
FROM node:24-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143 AS base
WORKDIR /app

FROM base AS build
ENV CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0
# corepack installs the exact pnpm named in packageManager.
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm build
# Drop development dependencies: reinstall production ones from the same lockfile.
RUN find . -name node_modules -type d -prune -exec rm -rf {} + \
  && pnpm install --prod --frozen-lockfile --ignore-scripts

FROM base AS runtime
ENV NODE_ENV=production
# Files stay owned by root, so the process cannot change its own code.
COPY --from=build /app /app
USER node
# No HEALTHCHECK yet: the processes expose no health endpoint so far (docs/contracts/runtime.md, "Health").
# Add it, on a port that is not published, together with that endpoint.
CMD ["node", "apps/bot/dist/main.js"]
