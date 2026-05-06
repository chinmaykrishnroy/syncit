FROM oven/bun:1 AS deps
WORKDIR /app

COPY package.json bun.lock turbo.json tsconfig.json ./
COPY apps/client/package.json ./apps/client/package.json
COPY apps/server/package.json ./apps/server/package.json
COPY packages/shared/package.json ./packages/shared/package.json

RUN bun install --frozen-lockfile --ignore-scripts

FROM deps AS server-build
WORKDIR /app

COPY . .

RUN bun run build --filter=server

FROM deps AS client-build
WORKDIR /app

COPY . .

ARG NEXT_PUBLIC_DEMO_MODE=0
ARG NEXT_PUBLIC_API_URL=
ARG NEXT_PUBLIC_WS_URL=
ENV NEXT_PUBLIC_DEMO_MODE=$NEXT_PUBLIC_DEMO_MODE
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_WS_URL=$NEXT_PUBLIC_WS_URL

RUN bun run build --filter=client

FROM oven/bun:1-slim AS server
WORKDIR /app

ARG TARGETARCH
ENV NODE_ENV=production
ENV PORT=8080

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg \
  && case "${TARGETARCH}" in \
    arm64) YTDLP_ASSET="yt-dlp_linux_aarch64" ;; \
    amd64|"") YTDLP_ASSET="yt-dlp_linux" ;; \
    *) YTDLP_ASSET="yt-dlp" ;; \
  esac \
  && curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/latest/download/${YTDLP_ASSET}" -o /usr/local/bin/yt-dlp \
  && chmod a+rx /usr/local/bin/yt-dlp \
  && /usr/local/bin/yt-dlp --version \
  && apt-get purge -y --auto-remove curl \
  && rm -rf /var/lib/apt/lists/*

COPY --from=deps /app/node_modules ./node_modules
COPY --from=server-build /app/apps/server/package.json ./apps/server/package.json
COPY --from=server-build /app/apps/server/dist ./apps/server/dist
COPY --from=server-build /app/packages/shared ./packages/shared
COPY --from=server-build /app/package.json ./package.json

WORKDIR /app/apps/server

EXPOSE 8080
CMD ["bun", "run", "dist/index.js"]

FROM oven/bun:1-slim AS client
WORKDIR /app

ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
ENV PORT=3000

COPY --from=deps /app/node_modules ./node_modules
COPY --from=client-build /app/apps/client/package.json ./apps/client/package.json
COPY --from=client-build /app/apps/client/.next ./apps/client/.next
COPY --from=client-build /app/apps/client/public ./apps/client/public
COPY --from=client-build /app/apps/client/next.config.ts ./apps/client/next.config.ts
COPY --from=client-build /app/package.json ./package.json

WORKDIR /app/apps/client

EXPOSE 3000
CMD ["bun", "run", "start"]
