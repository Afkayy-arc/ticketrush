FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
COPY scripts ./scripts
USER node
# Node runs TypeScript directly, so there is no build step.
CMD ["node", "src/api.ts"]
