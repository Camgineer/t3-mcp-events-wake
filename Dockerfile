FROM node:22-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY bin/ bin/
COPY src/ src/
COPY recipes/ recipes/

RUN mkdir -p /app/data && chown node:node /app/data && chmod 0700 /app/data

USER node

VOLUME ["/app/data"]

ENTRYPOINT ["node", "/app/bin/t3-mcp-events-wake.js"]
CMD ["run"]
