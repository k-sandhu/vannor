# syntax=docker/dockerfile:1
# --- build stage ---
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci || npm install
COPY . .
RUN npm run build

# --- test stage (vitest) — run explicitly: docker build --target test . ---
FROM build AS test
RUN npm run test

# --- serve stage (nginx static + /api proxy to the gateway) ---
FROM nginx:1.27-alpine AS serve
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
