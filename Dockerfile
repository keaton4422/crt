# Tiny single-stage image. The app is a Node server + static assets, no build
# step — straight into Alpine Node for the smallest footprint.
FROM node:20-alpine

WORKDIR /app

# Install only runtime deps. No devDependencies declared.
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src
COPY public ./public
# config/ is intentionally NOT copied — it's bind-mounted at runtime so edits
# survive image rebuilds.

ENV NODE_ENV=production
ENV PORT=1238
ENV CRT_CONFIG_DIR=/config
EXPOSE 1238

CMD ["node", "src/server.js"]
