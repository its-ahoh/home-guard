FROM node:22-alpine3.22 AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

# Alpine 3.22 has Python 3.12. pyatv crashes on Python 3.14, which newer Alpine versions have.
FROM node:22-alpine3.22
# pyatv's atvremote streams the alarm sound to HomePods over AirPlay
RUN apk add --no-cache python3 py3-pip build-base python3-dev libffi-dev \
 && pip3 install --no-cache-dir --break-system-packages pyatv \
 && apk del build-base python3-dev libffi-dev \
 && atvremote --version | grep atvremote
WORKDIR /app
ENV NODE_ENV=production HOME_GUARD_DATA=/data
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY sounds ./sounds
COPY web ./web
VOLUME /data
CMD ["node", "dist/index.js"]
