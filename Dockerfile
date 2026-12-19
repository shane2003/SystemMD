# WhatsApp listener + API on one container. Needs a PERSISTENT VOLUME mounted at /data (WhatsApp login, results.csv, media ...).
FROM node:20-bookworm-slim

# chromium = the hidden browser of whatsapp-web.js / MOHRE.  procps = pgrep / pkill used by chrome-guard.js.  git = only if package.json installs whatsapp-web.js from GitHub
RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium procps git ca-certificates fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PUPPETEER_SKIP_DOWNLOAD=true PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    DATA_DIR=/data WA_SESSION_DIR=/data/wa-session API_HOST=0.0.0.0

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY . .

VOLUME /data
CMD ["node", "wa-listener.js"]
