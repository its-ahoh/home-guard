# Plain JavaScript, so one build fits every processor
FROM --platform=$BUILDPLATFORM node:22-alpine3.22 AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

# Alpine 3.22 has Python 3.12. pyatv crashes on Python 3.14, which newer Alpine versions have.
FROM node:22-alpine3.22
# play.py uses pyatv to stream the alarm sound to HomePods over AirPlay. pyatv 0.18.0 can't connect to them with
# srptools 2, which pip would choose. The python3 line stops the build if the two don't fit.
RUN apk add --no-cache python3 py3-pip build-base python3-dev libffi-dev \
 && pip3 install --no-cache-dir --break-system-packages pyatv==0.18.0 srptools==1.0.1 \
 && python3 -c "from pyatv.auth.hap_srp import SRPAuthHandler as H; h = H(); h.initialize(); h.step1(1234)" \
 && apk del build-base python3-dev libffi-dev \
 && atvremote --version | grep atvremote
WORKDIR /app
ENV NODE_ENV=production HOME_GUARD_DATA=/data
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json play.py ./
COPY sounds ./sounds
COPY web ./web
VOLUME /data
CMD ["node", "dist/index.js"]
