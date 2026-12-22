# Multi-stage production build for Dellivery NDR Rescue (Node 24 + SQLite + Hono + React SPA)
FROM node:24-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8787
COPY --from=builder /app/package.json /app/package-lock.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/migrations ./migrations
COPY --from=builder /app/shared ./shared
COPY --from=builder /app/src/worker ./src/worker
COPY --from=builder /app/scripts/local-server.ts ./scripts/local-server.ts
RUN mkdir -p /app/data
EXPOSE 8787
CMD ["npx", "tsx", "scripts/local-server.ts"]
