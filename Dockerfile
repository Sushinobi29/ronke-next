# syntax=docker/dockerfile:1
#
# The quest board as a long-lived server.
#
# Next.js runs perfectly well outside Vercel; what changes is that the process
# stays up between requests, so the writer keeps the day in memory rather than
# rebuilding it from whichever instance happens to answer.
#
# Whether this container is the writer is decided by QUEST_WRITER at run time,
# never by the image. Exactly one deployment may hold that job.

# pnpm, pinned to the version Vercel resolves, because the box has to build
# the same dependency tree as production. The repo also carries a stale
# package-lock.json; `npm ci` against it fails on cmdk's React 18 peer, which
# is the first thing that goes wrong if anyone reaches for npm here.
FROM node:22-alpine AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.28.0 --activate
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

ENV DOCKER_BUILD=1
ENV NEXT_TELEMETRY_DISABLED=1
COPY . .
# NEXT_PUBLIC_* are inlined into the client bundle while it is built, so they
# have to be here and not only at run time. Passed in as build args from the
# secrets file; nothing with a value in it belongs in this image or this repo.
ARG NEXT_PUBLIC_BASE_URL
ARG NEXT_PUBLIC_RONIN_API_KEY
ENV NEXT_PUBLIC_BASE_URL=$NEXT_PUBLIC_BASE_URL
ENV NEXT_PUBLIC_RONIN_API_KEY=$NEXT_PUBLIC_RONIN_API_KEY
# next/font/google is fetched during the build, so this stage needs the network.
RUN pnpm run build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
RUN addgroup -g 1001 -S nodejs && adduser -u 1001 -S next -G nodejs

# Read from disk at run time by utils/nft-loader.ts, relative to the working
# directory. The standalone build does not trace plain data files, so they are
# copied in by hand; without them /api/nfts answers with an empty collection.
COPY --from=build /app/nft-statistics.json ./nft-statistics.json
COPY --from=build /app/data ./data
COPY --from=build /app/public ./public

COPY --from=build --chown=next:nodejs /app/.next/standalone ./
COPY --from=build --chown=next:nodejs /app/.next/static ./.next/static

USER next
# No EXPOSE and no published port: the tunnel reaches this on the compose
# network, and the firewall allows nothing but SSH.
CMD ["node", "server.js"]
