FROM node:22-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY src ./src
COPY openapi.yaml ./openapi.yaml
ENV NODE_ENV=production PORT=8080 DB_PATH=/data/tomato.db
RUN mkdir -p /data
EXPOSE 8080
CMD ["node", "src/index.js"]
