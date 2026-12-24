# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS build
WORKDIR /opt/agentgate
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src/ ./src/
RUN npm run build

FROM node:22-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/bdbrown4/agentgate" \
      org.opencontainers.image.title="AgentGate Connect"
ENV NODE_ENV=production
WORKDIR /opt/agentgate
COPY --from=build /opt/agentgate/dist ./dist/
COPY package.json LICENSE ./
COPY bin/ ./bin/
USER node
EXPOSE 3000
ENTRYPOINT ["node", "bin/agentgate.js"]
CMD ["connect", "/config/agentgate.json", "--host", "0.0.0.0", "--port", "3000"]
