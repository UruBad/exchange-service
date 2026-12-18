FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/emulator/package.json apps/emulator/
COPY apps/web/package.json apps/web/
RUN npm ci
COPY apps ./apps
RUN npm run build

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/emulator/package.json apps/emulator/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev -w apps/api -w apps/emulator --include-workspace-root=false
COPY --from=build /app/apps/api/dist apps/api/dist
COPY --from=build /app/apps/emulator/dist apps/emulator/dist
COPY --from=build /app/apps/web/dist apps/web/dist
COPY apps/api/migrations apps/api/migrations
COPY apps/emulator/migrations apps/emulator/migrations
USER node
# The command is chosen per service in compose.yaml.
CMD ["node", "apps/api/dist/main.js"]
