FROM node:22.14-alpine

WORKDIR /app

COPY package.json ./
COPY src/ ./src/
COPY app-manifest.json ./

RUN mkdir -p /app/data && chown -R node:node /app
USER node

ENV NODE_ENV=production
ENV NODE_OPTIONS="--disable-warning=ExperimentalWarning"
ENV PORT=3000
ENV HOST=0.0.0.0
ENV SQLITE_PATH=/app/data/copilot-seat-guard.db

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health || exit 1

CMD ["node", "src/index.js"]
