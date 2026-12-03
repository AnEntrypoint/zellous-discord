FROM scratch AS npmseed

FROM node:24-alpine AS build
ARG NPM_CACHE_ID=zdb-npm
RUN apk add --no-cache git
WORKDIR /app
ENV npm_config_fetch_timeout=60000 npm_config_fetch_retries=5 npm_config_fetch_retry_mintimeout=5000 npm_config_fetch_retry_maxtimeout=30000 npm_config_audit=false npm_config_fund=false
COPY package*.json ./
RUN --mount=type=cache,id=${NPM_CACHE_ID},target=/root/.npm --mount=type=bind,from=npmseed,target=/npmseed if [ -d /npmseed/_cacache ]; then mkdir -p /root/.npm/_cacache && cp -r /npmseed/_cacache/. /root/.npm/_cacache/; fi && npm ci --ignore-scripts --prefer-offline
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM build AS npmcache-export
ARG NPM_CACHE_ID=zdb-npm
RUN --mount=type=cache,id=${NPM_CACHE_ID},target=/root/.npm mkdir -p /out && if [ -d /root/.npm/_cacache ]; then cp -r /root/.npm/_cacache /out/; fi

FROM scratch AS npmcache
COPY --from=npmcache-export /out/ /

FROM node:24-alpine AS runtime
ENV NODE_ENV=production HEALTH_HOST=0.0.0.0
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN mkdir -p /app/data && chown node:node /app/data
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+(process.env.HEALTH_PORT||8789)+'/ready',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/cli.js", "serve"]
