FROM node:22-alpine AS builder
WORKDIR /app

COPY package*.json ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi

COPY webapp/package*.json ./webapp/
RUN cd webapp && (if [ -f package-lock.json ]; then npm ci; else npm install; fi)

COPY tsconfig.json ./
COPY src ./src
COPY webapp ./webapp
RUN npm run build && npm run build:webapp

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY package*.json ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public
RUN mkdir -p /app/data

CMD ["node", "dist/index.js"]
