FROM node:24-slim AS builder
WORKDIR /app

COPY package.json package-lock.json* tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/plugins/spotify/package.json packages/plugins/spotify/
COPY packages/plugins/netease/package.json packages/plugins/netease/
COPY packages/plugins/youtube-music/package.json packages/plugins/youtube-music/
COPY packages/plugins/qq-music/package.json packages/plugins/qq-music/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/

RUN npm ci

COPY packages ./packages
RUN npm run build

FROM node:24-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0
ENV MSYNC_DATA_DIR=/data

COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages/shared/package.json ./packages/shared/
COPY --from=builder /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder /app/packages/plugins/spotify/package.json ./packages/plugins/spotify/
COPY --from=builder /app/packages/plugins/spotify/dist ./packages/plugins/spotify/dist
COPY --from=builder /app/packages/plugins/netease/package.json ./packages/plugins/netease/
COPY --from=builder /app/packages/plugins/netease/dist ./packages/plugins/netease/dist
COPY --from=builder /app/packages/plugins/youtube-music/package.json ./packages/plugins/youtube-music/
COPY --from=builder /app/packages/plugins/youtube-music/dist ./packages/plugins/youtube-music/dist
COPY --from=builder /app/packages/plugins/qq-music/package.json ./packages/plugins/qq-music/
COPY --from=builder /app/packages/plugins/qq-music/dist ./packages/plugins/qq-music/dist
COPY --from=builder /app/packages/server/package.json ./packages/server/
COPY --from=builder /app/packages/server/dist ./packages/server/dist
COPY --from=builder /app/packages/web/dist ./packages/web/dist

VOLUME ["/data"]
EXPOSE 3000

CMD ["node", "packages/server/dist/index.js"]
