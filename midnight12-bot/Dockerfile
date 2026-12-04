# Build context must be midnight12-bot/ so both bot/ and public/evidence/ are included.
FROM node:22-alpine

WORKDIR /app/bot

RUN npm install -g pnpm@11.25.0

COPY bot/package.json bot/pnpm-lock.yaml bot/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod

COPY --chown=node:node bot/*.mjs ./
COPY --chown=node:node public/evidence /app/public/evidence

ENV NODE_ENV=production
ENV PORT=8080

USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.mjs"]
