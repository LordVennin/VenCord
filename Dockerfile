FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci
COPY . .
RUN npm run build --workspace web

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production \
    API_HOST=0.0.0.0 \
    PORT=3001 \
    DATABASE_PATH=/data/api.sqlite
# The API has a runtime dependency (web-push), so production node_modules must
# exist in the final image — it previously shipped with none because the server
# was pure Node stdlib.
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/apps/api/src ./apps/api/src
COPY --from=build /app/apps/web/dist ./apps/web/dist
# Mount a persistent volume (e.g. a Railway Volume) at /data or the
# database resets on every redeploy.
EXPOSE 3001
CMD ["node", "--experimental-strip-types", "apps/api/src/index.ts"]
