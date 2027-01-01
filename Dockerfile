# One image for the three processes (bot, web, migrate); the command picks the process.
# Secrets never enter the image: no ARG or ENV for them. They are files mounted at run time.
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS base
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
# No HEALTHCHECK here: one image runs three processes with different checks, so compose.yaml declares them
# (docs/contracts/runtime.md, "Health").
CMD ["node", "apps/bot/dist/main.js"]
