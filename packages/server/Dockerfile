# Build it from the root of the repository:
#   docker build -f packages/server/Dockerfile -t recado-server .
FROM node:22-alpine AS build
WORKDIR /repo
RUN npm install --global pnpm@10.30.2
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/queue packages/queue
COPY packages/server packages/server
RUN pnpm install --frozen-lockfile --ignore-scripts --filter recado-server...
RUN pnpm --filter recado-server... run build
RUN pnpm --filter recado-server --prod --legacy --ignore-scripts deploy /app

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app .
USER node
EXPOSE 8080 8081 8082
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-8080}/healthz"
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["start"]
